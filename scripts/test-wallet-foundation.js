const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table brands(id text primary key); insert into brands values ('a'),('b');
      create table billing_subscriptions(id uuid primary key);
      create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
    await db.exec(fs.readFileSync('supabase/migrations/0064_wallet_usage_foundation.sql', 'utf8'));
    const cycle = randomUUID();
    await db.query(`insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
      values($1,'a',now()-interval '1 hour',now()+interval '29 days',100)`, [cycle]);
    const reserve = (id, tokens, brand = 'a') => db.query(
      'select reserve_wallet_usage($1,$2,\'widget\',\'model\',$3,1000000) as state',
      [id, brand, tokens]
    ).then(result => result.rows[0].state);
    const first = randomUUID();
    assert.equal(await reserve(first, 80), 'allowed');
    assert.equal(await reserve(first, 80), 'duplicate');
    assert.equal(await reserve(randomUUID(), 30), 'insufficient_credit');
    const deposit = randomUUID();
    assert.equal((await db.query('select post_wallet_credit($1,\'a\',\'test-capture\',100) as state', [deposit])).rows[0].state, 'posted');
    assert.equal((await db.query('select post_wallet_credit($1,\'a\',\'test-capture\',100) as state', [randomUUID()])).rows[0].state, 'already_posted');
    const second = randomUUID();
    assert.equal(await reserve(second, 30), 'allowed');
    assert.equal(await reserve(randomUUID(), 1, 'b'), 'cycle_missing');
    assert.equal((await db.query('select settle_wallet_usage($1,25) as state', [first])).rows[0].state, 'settled');
    assert.equal((await db.query('select settle_wallet_usage($1,25) as state', [first])).rows[0].state, 'already_settled');
    await assert.rejects(db.query('select settle_wallet_usage($1,26)', [first]));
    const state = (await db.query(`select c.included_used,c.included_reserved,a.available_subpaise,a.reserved_subpaise
      from ai_usage_cycles c join ai_credit_accounts a using(brand_id) where c.brand_id='a'`)).rows[0];
    assert.deepEqual(state, { included_used: 25, included_reserved: 20, available_subpaise: 90, reserved_subpaise: 10 });
    assert.equal((await db.query('select settle_wallet_usage($1,null) as state', [second])).rows[0].state, 'unknown');
    assert.equal((await db.query('select status from ai_wallet_reservations where id=$1', [second])).rows[0].status, 'unknown');
    await db.exec('set role authenticated');
    await assert.rejects(reserve(randomUUID(), 1));
    await db.exec('reset role');
    console.log('PASS wallet split, credit idempotency, settlement, unknown usage, tenant isolation and RLS');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
