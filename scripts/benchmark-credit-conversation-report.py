"""Compare credit analytics on a disposable native PostgreSQL instance."""
import getpass
import json
from decimal import Decimal
from pathlib import Path
import statistics
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase" / "migrations"
BASELINE = MIGRATIONS / "20261221021542_share_reconciled_credit_usage_in_analytics.sql"
CANDIDATE = MIGRATIONS / "20261221025913_optimize_credit_conversation_report.sql"
HISTORY = MIGRATIONS / "20261221033000_add_daily_channel_credit_history.sql"
FIXTURE = ROOT / "scripts" / "fixtures" / "credit-conversation-volume.sql"
DATE_RANGE = "date '2026-09-01',date '2026-12-02'"
OWNER_READ = f"select public.read_customer_credit_usage('target','benchmark-owner',{DATE_RANGE})"
SHARED_READ = f"select public.read_shared_workspace_credit_usage('target','benchmark-manager',{DATE_RANGE})"


def run(*args, input_text=None):
    result = subprocess.run(args, input=input_text, text=True, capture_output=True, timeout=90)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip())
    return result.stdout


def compare(sql):
    baseline_sql = BASELINE.read_text()
    reset_body = baseline_sql.split("revoke all on function public.build_reconciled_credit_usage", 1)[0]
    reset_body = reset_body.replace("create function public.build_", "create or replace function public.build_", 1)
    reset_shared = baseline_sql.replace("create function public.", "create or replace function public.")
    sql(FIXTURE.read_text())
    sql(baseline_sql)
    inventory = json.loads(sql("""
      select jsonb_build_object(
        'reservations',(select count(*) from ai_wallet_reservations),
        'events',(select count(*) from ai_usage_events),
        'chat_rows',(select count(*) from chat_logs),
        'workspaces',(select count(distinct brand_id) from ai_wallet_reservations)
      )
    """))
    print(json.dumps({"fixture": inventory}), flush=True)
    for density in ("mixed activity", "all target messages have replies"):
        if density.startswith("all"):
            sql("""update chat_logs set source='human_agent',reply='Fixture reply'
                   where brand_id='target' and source is null; analyze chat_logs;""")
        sql(reset_shared)
        expected = json.loads(sql("set role service_role;" + OWNER_READ))
        projected = {k: v for k, v in expected.items() if k not in ("includedCredits", "purchasedCredits")}
        assert expected["consumedCredits"] == "1875"
        assert expected["completedRequests"] == 7500
        assert len(expected["daily"]) == 93
        assert expected["channels"] == {"website": "625", "whatsapp": "625", "instagram": "625"}
        for name, migration in (("baseline", reset_body), ("optimized", CANDIDATE.read_text()),
                                ("daily history", HISTORY.read_text())):
            sql(migration)
            actual = json.loads(sql("set role service_role;" + OWNER_READ))
            shared = json.loads(sql("set role service_role;" + SHARED_READ))
            if name == "daily history":
                history = actual.pop("dailyChannels")
                assert shared.pop("dailyChannels") == history
                assert 0 < len(history) <= 93 * 3
                assert sum(Decimal(row["credits"]) for row in history) == Decimal(expected["consumedCredits"])
                for count in ("aiReplies", "humanReplies"):
                    assert sum(row[count] for row in history) == expected["conversations"][count]
            assert actual == expected
            assert shared == projected
            assert sql("set role service_role;" + SHARED_READ.replace("benchmark-manager", "ungranted")) == ""
            runs = []
            for _ in range(5):
                result = sql("""
                  set role service_role;
                  set work_mem='2184kB';
                  explain (analyze,buffers,timing off,format json)
                """ + OWNER_READ)
                runs.append(json.loads(result)[0])
            print(json.dumps({
                "density": density,
                "version": name,
                "median_ms": round(statistics.median(run["Execution Time"] for run in runs[1:]), 2),
                "temp_blocks_written": runs[-1]["Plan"]["Temp Written Blocks"],
            }), flush=True)


def main():
    programs = Path(run("pg_config", "--bindir").strip())
    with tempfile.TemporaryDirectory(prefix="teviq-credit-report-", dir="/tmp") as directory:
        directory = Path(directory)
        data, socket = directory / "data", directory / "socket"
        socket.mkdir()
        user = getpass.getuser()
        run(programs / "initdb", "-D", data, "-U", user, "-A", "trust", "--locale=en_US.UTF-8", "--no-instructions")
        run(programs / "pg_ctl", "-D", data, "-l", directory / "server.log",
            "-o", f"-c listen_addresses='' -k {socket}", "-w", "start")
        try:
            def sql(query):
                return run(programs / "psql", "-h", socket, "-U", user, "-d", "postgres",
                           "-XqAt", "-v", "ON_ERROR_STOP=1", input_text=query).strip()

            compare(sql)
        finally:
            run(programs / "pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


if __name__ == "__main__":
    main()
