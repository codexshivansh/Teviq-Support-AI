const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { parse } = require('dotenv');

const staging = parse(fs.readFileSync('.env.staging'));
const ref = 'eqhuiejxacgjmgrbubgw';
const database = new URL(staging.DATABASE_URL);
assert.equal(staging.SUPABASE_URL, `https://${ref}.supabase.co`);
assert.equal(staging.ISOLATED_TEST_BACKEND_URL, 'https://teviq-support-ai-staging.onrender.com');
assert.equal(database.username, `postgres.${ref}`);
assert.ok(database.hostname.endsWith('.pooler.supabase.com') && database.pathname === '/postgres' && database.password);
assert.match(staging.RAZORPAY_KEY_ID, /^rzp_test_[a-zA-Z0-9]+$/);

const password = decodeURIComponent(database.password);
database.password = '';
database.search = '?sslmode=require';
const jobs = [
  ['teviq-billing-test-subscriptions', '/reconcile-billing'],
  ['teviq-billing-test-wallet', '/reconcile-wallet'],
  ['teviq-billing-test-issues', '/billing-issues']
];
const jobNames = jobs.map(([name]) => `'${name}'`).join(', ');

function query(sql) {
  return execFileSync(process.env.TEVIQ_PSQL_BIN || 'psql', [
    '-XqAt', database.toString(), '-v', 'ON_ERROR_STOP=1', '-c', sql
  ], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: '10' } }).trim();
}

async function run() {
  const operation = process.argv[2];
  if (operation === 'install') {
    const response = await fetch(`${staging.ISOLATED_TEST_BACKEND_URL}/health`, {
      redirect: 'error', signal: AbortSignal.timeout(15000)
    });
    const health = await response.json();
    assert.ok(response.ok && health.ok && health.environment === 'staging');
    assert.equal(health.revision, process.argv[3], 'Pass the deployed scheduler revision');
    assert.match(health.revision, /^[0-9a-f]{40}$/);

    const minute = (new Date().getUTCMinutes() + 2) % 60;
    const commands = jobs.map(([name, route], offset) => `
      select cron.schedule('${name}', '${(minute + offset) % 60} * * * *',
        $$select billing_test_scheduler.dispatch('${route}');$$);`);
    query(`begin;
      do $$ begin
        if to_regprocedure('public.claim_billing_test_scheduled_job(uuid)') is null
          or to_regprocedure('public.claim_billing_test_scheduler_dispatch(text,text)') is not null then
          raise exception 'Apply the private staging scheduler migration before installing Cron';
        end if;
      end $$;
      create extension if not exists pg_cron;
      create extension if not exists pg_net;
      ${commands.join('\n')}
      select cron.alter_job(jobid, active := true) from cron.job where jobname in (${jobNames});
      commit;`);
  } else if (operation !== 'status') {
    throw new Error('Use install with the deployed staging revision, or status.');
  }

  const result = query(`set default_transaction_read_only = on;
    select json_build_object(
      'jobs', (select json_agg(json_build_object('name',jobname,'schedule',schedule,'active',active) order by jobname)
        from cron.job where jobname in (${jobNames})),
      'requests', (select json_agg(row_to_json(r)) from (
        select d.request_id, d.route, d.queued_at, d.claimed_at, d.finished_at, d.result,
          coalesce(d.http_status,n.status_code) as wake_http_status, coalesce(d.timed_out,n.timed_out) as wake_timed_out
        from billing_test_scheduler.dispatches d left join net._http_response n on n.id=d.request_id
        order by d.queued_at desc limit 12
      ) r)
    );`);
  console.log(JSON.stringify(JSON.parse(result)));
}

run().catch(error => {
  console.error(error.code === 'ERR_ASSERTION' ? error.message : 'Could not configure or read the isolated billing scheduler.');
  process.exitCode = 1;
});
