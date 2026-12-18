"""Exercise the production inbox claim and transition SQL across real PostgreSQL sessions."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import tempfile
from threading import Barrier
from uuid import uuid4

MIGRATIONS = Path(__file__).resolve().parents[1] / "supabase" / "migrations"


def run(*args, script=None):
    return subprocess.run(
        args, input=script, text=True, stdout=subprocess.PIPE, check=True, timeout=30
    ).stdout.strip()


def verify(socket):
    def sql(query):
        return run(
            "psql", "-h", str(socket), "-d", "postgres", "-XAtq", "-v", "ON_ERROR_STOP=1",
            script=query,
        )

    def compete(operation, count=12):
        barrier = Barrier(count)

        def attempt(_):
            worker = uuid4()
            barrier.wait(timeout=10)
            return sql(operation(worker))

        with ThreadPoolExecutor(max_workers=count) as pool:
            return list(pool.map(attempt, range(count)))

    sql("""
      create role anon;
      create role authenticated;
      create role service_role;
      create table brands (id text primary key);
      create table instagram_webhook_events (message_id text primary key);
      insert into brands values ('workspace-a'), ('workspace-b');
    """)
    for migration in ("0028_add_channel_message_inbox.sql", "0029_add_channel_inbox_review.sql"):
        sql((MIGRATIONS / migration).read_text())
    sql("""
      insert into channel_message_inbox
        (channel, account_id, message_id, brand_id, customer_id, message, event_at)
      values
        ('whatsapp', 'account-a', 'first', 'workspace-a', 'customer', 'First', now()),
        ('whatsapp', 'account-a', 'second', 'workspace-a', 'customer', 'Second', now()),
        ('instagram', 'account-b', 'parallel', 'workspace-b', 'customer', 'Parallel', now());
    """)

    def claim(worker):
        return f"""
          set role service_role;
          select id, message_id, worker_id from claim_channel_message('{worker}');
        """

    claims = [row.split("|") for row in compete(claim) if row]
    assert sorted(row[1] for row in claims) == ["first", "parallel"], claims
    event_id, _, first_worker = next(row for row in claims if row[1] == "first")

    def transition(worker, action, reply="null"):
        return f"""
          set role service_role;
          select transition_channel_message({event_id},'{worker}','{action}',{reply});
        """

    assert compete(lambda worker: transition(worker, "ready", "'Invalid'")) == ["f"] * 12
    assert sql(transition(first_worker, "ready", "'Saved answer'")) == "t"
    sql(f"update channel_message_inbox set lease_until=now()-interval '1 second' where id={event_id};")
    recovery = [row.split("|") for row in compete(claim) if row]
    assert len(recovery) == 1 and recovery[0][:2] == [event_id, "first"], recovery
    current_worker = recovery[0][2]
    assert current_worker != first_worker
    assert sql(f"select reply from channel_message_inbox where id={event_id};") == "Saved answer"
    assert sql(transition(first_worker, "sending")) == "f"
    assert sql(transition(current_worker, "sending")) == "t"
    sql(f"update channel_message_inbox set lease_until=now()-interval '1 second' where id={event_id};")
    assert compete(claim) == [""] * 12
    assert sql(f"select status, error_code from channel_message_inbox where id={event_id};") == (
        "needs_review|interrupted_sending"
    )
    assert sql(f"""
      set role service_role;
      select review_channel_message({event_id},'workspace-b','operator','resolve','Evidence reviewed');
      select review_channel_message({event_id},'workspace-a','operator','resolve','Evidence reviewed');
    """) == "f\nt"
    resumed = [row.split("|") for row in compete(claim) if row]
    assert len(resumed) == 1 and resumed[0][1] == "second", resumed


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="teviq-inbox-pg-", dir="/tmp") as directory:
        socket = Path(directory)
        data = socket / "data"
        run("initdb", "-D", str(data), "-A", "trust", "--no-instructions")
        run("pg_ctl", "-D", str(data), "-l", str(socket / "postgres.log"),
            "-o", f"-h '' -k {socket} -F -c unix_socket_permissions=0700", "-w", "start")
        try:
            verify(socket)
        finally:
            run("pg_ctl", "-D", str(data), "-m", "immediate", "-w", "stop")
    print("PASS concurrent inbox claims, fenced recovery, uncertain-send quarantine and scoped resolution")
