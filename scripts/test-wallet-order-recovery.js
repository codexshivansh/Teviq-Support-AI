const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const {PGlite} = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table brands(id text primary key); insert into brands values('a');
      create table billing_subscriptions(id uuid primary key);
      create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
    for (const migration of ['0064_wallet_usage_foundation.sql','0076_verified_wallet_recharges.sql',
      '0077_wallet_recharge_review.sql','0079_wallet_order_recovery.sql'])
      await db.exec(fs.readFileSync(`supabase/migrations/${migration}`, 'utf8'));
    const id = randomUUID();
    await db.query(`insert into ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,
      tax_paise,total_paise,status) values($1,'a','owner',10000,1800,11800,'intent')`, [id]);
    await assert.rejects(db.query(`select attach_verified_wallet_order($1,'order_good',10000,'INR','admin','created')`, [id]), /Recharge recovery conflict/);
    assert.equal((await db.query('select count(*)::integer n from ai_wallet_order_recovery_audit')).rows[0].n, 0);
    assert.equal((await db.query(`select attach_verified_wallet_order($1,'order_good',11800,'INR','admin','created') state`, [id])).rows[0].state,'attached');
    assert.equal((await db.query(`select attach_verified_wallet_order($1,'order_good',11800,'INR','admin','created') state`, [id])).rows[0].state,'already_attached');
    await assert.rejects(db.query(`select attach_verified_wallet_order($1,'order_other',11800,'INR','admin','created')`, [id]), /Recharge recovery conflict/);
    assert.equal((await db.query('select count(*)::integer n from ai_wallet_order_recovery_audit')).rows[0].n, 1);
    await db.exec('set role authenticated');
    await assert.rejects(db.query('select * from ai_wallet_order_recovery_audit'));
    await assert.rejects(db.query(`select attach_verified_wallet_order($1,'order_other',11800,'INR','admin','created')`, [id]));
    await db.exec('reset role');
    console.log('PASS wallet order recovery: amount guard, atomic attach, audit, replay and access');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
