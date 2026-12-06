const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table brands(id text primary key); insert into brands values ('client');
      create table billing_subscriptions(id uuid primary key,brand_id text,plan_version text,
        access_started_at timestamptz,trial_ends_at timestamptz);
      create table billing_subscription_payments(subscription_id uuid,payment_id text primary key,
        period_start timestamptz,period_end timestamptz);
      create table ai_usage_events(brand_id text,created_at timestamptz,total_tokens integer,reserved_tokens integer);
      create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
    for (const migration of ['0064_wallet_usage_foundation.sql', '0065_subscription_usage_cycles.sql']) {
      await db.exec(fs.readFileSync(`supabase/migrations/${migration}`, 'utf8'));
    }
    const subscriptionId = randomUUID();
    await db.query(`insert into billing_subscriptions values($1,'client','starter-test-v1',now()-interval '1 hour',now()+interval '77 hours')`, [subscriptionId]);
    await db.exec(`insert into ai_usage_events values('client',now()-interval '30 minutes',25000,30000)`);
    const trial = (await db.query('select record_subscription_usage_cycle($1) as id', [subscriptionId])).rows[0].id;
    assert.equal((await db.query('select record_subscription_usage_cycle($1) as id', [subscriptionId])).rows[0].id, trial);
    const trialRow = (await db.query('select cycle_kind,included_allowance,included_used from ai_usage_cycles where id=$1', [trial])).rows[0];
    assert.deepEqual(trialRow, { cycle_kind: 'trial', included_allowance: 100000, included_used: 25000 });
    await db.query(`insert into billing_subscription_payments values($1,'pay-1',now()+interval '77 hours',now()+interval '32 days')`, [subscriptionId]);
    const paid = (await db.query(`select record_subscription_usage_cycle($1,'pay-1') as id`, [subscriptionId])).rows[0].id;
    assert.equal((await db.query(`select record_subscription_usage_cycle($1,'pay-1') as id`, [subscriptionId])).rows[0].id, paid);
    assert.equal((await db.query('select included_allowance from ai_usage_cycles where id=$1', [paid])).rows[0].included_allowance, 1000000);
    await db.exec('set role authenticated');
    await assert.rejects(db.query('select record_subscription_usage_cycle($1)', [subscriptionId]));
    await db.exec('reset role');
    console.log('PASS trial/paid cycle idempotency, legacy usage preservation and RPC isolation');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
