const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();
 try{
  await db.exec(`create role anon; create role authenticated; create role service_role;
   create table brands(id text primary key); insert into brands values('a'),('b');
   create table billing_subscriptions(id uuid primary key);
   create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
  for(const name of ['0064_wallet_usage_foundation.sql','0076_verified_wallet_recharges.sql',
   '0077_wallet_recharge_review.sql','20261208013011_guard_wallet_posting_during_review.sql'])
   await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
  const id=randomUUID();
  await db.query(`insert into ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,
   total_paise,provider_order_id,status) values($1,'a','owner-a',10000,1800,11800,'order_one','order_created')`,[id]);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'b','order_one',
   'pay_one',11800,'INR')`,[id]),/Recharge not found/);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_one',
   'pay_one',10000,'INR')`,[id]),/Payment evidence mismatch/);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_one',
   'pay_one',null,null)`,[id]),/Payment evidence mismatch/);
  await db.query('update ai_wallet_recharges set review_required=true where id=$1',[id]);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_one',
   'pay_one',11800,'INR')`,[id]),/Recharge requires review/);
  assert.equal((await db.query('select count(*)::integer as n from ai_credit_ledger')).rows[0].n,0);
  await db.query('update ai_wallet_recharges set review_required=false where id=$1',[id]);
  assert.equal((await db.query(`select post_verified_wallet_recharge($1,'a','order_one',
   'pay_one',11800,'INR') as state`,[id])).rows[0].state,'posted');
  assert.equal((await db.query(`select post_verified_wallet_recharge($1,'a','order_one',
   'pay_one',11800,'INR') as state`,[id])).rows[0].state,'already_posted');
  assert.equal((await db.query("select available_subpaise from ai_credit_accounts where brand_id='a'")).rows[0].available_subpaise,100000000);
  assert.equal((await db.query("select count(*)::integer as n from ai_credit_ledger where brand_id='a' and entry_type='deposit'")).rows[0].n,1);
  const other=randomUUID();
  await db.query(`insert into ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,
   total_paise,provider_order_id,status) values($1,'a','owner-a',10000,1800,11800,'order_two','order_created')`,[other]);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_two',
   'pay_one',11800,'INR')`,[other]),/duplicate key/);
  assert.equal((await db.query("select count(*)::integer as n from ai_credit_ledger where brand_id='a'")).rows[0].n,1,
   'duplicate payment rollback must also roll back ledger credit');
  await db.exec('set role authenticated');
  await assert.rejects(db.query('select * from ai_wallet_recharges'));
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_two',
   'pay_two',11800,'INR')`,[other]));
  await db.exec('reset role');
  console.log('PASS wallet recharge: tenant isolation, exact captured amount, single credit, replay and duplicate payment rollback');
 }finally{await db.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
