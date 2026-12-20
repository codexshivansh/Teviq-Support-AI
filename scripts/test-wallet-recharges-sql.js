const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();
 try{
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
   create table brands(id text primary key); insert into brands values('a'),('b');
   create table billing_subscriptions(id uuid primary key,brand_id text not null unique references brands(id),owner_user_id text not null);
   create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
  for(const name of ['0064_wallet_usage_foundation.sql','0076_verified_wallet_recharges.sql',
   '0077_wallet_recharge_review.sql','20261208013011_guard_wallet_posting_during_review.sql',
   '20261208013724_record_verified_wallet_refunds.sql','20261217073300_wallet_auto_topup_consent.sql',
   '20261217092457_reconcile_manual_wallet_refunds_and_disputes.sql','20261217100100_revoke_disabled_wallet_mandates.sql',
   '20261217204234_recover_manual_wallet_refund_evidence.sql','20261217210314_close_uncredited_manual_wallet_refunds.sql',
   '20261217211248_fence_uncredited_refund_payment_evidence.sql'])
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
  const recordRefund=(refundId,amount,cumulative,payment='pay_two')=>db.query(`select record_verified_wallet_refund(
   $1,'order_two',$2,$3,11800,$4,'INR',$5) as state`,[other,payment,refundId,amount,cumulative]);
  await assert.rejects(recordRefund('rfnd_fixture',100,99),/wallet_refund_evidence_mismatch/);
  assert.equal((await db.query('select count(*)::integer as n from ai_wallet_refund_events')).rows[0].n,0);
  assert.equal((await recordRefund('rfnd_fixture',100,100)).rows[0].state,'recorded');
  assert.deepEqual((await db.query('select review_required,review_reason from ai_wallet_recharges where id=$1',[other])).rows,
   [{review_required:true,review_reason:'processed_refund_webhook'}]);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_two',
   'pay_two',11800,'INR')`,[other]),/Recharge requires review/);
  await db.query("update ai_wallet_recharges set review_required=true,review_reason='other_review' where id=$1",[other]);
  assert.equal((await recordRefund('rfnd_fixture',100,100)).rows[0].state,'already_recorded');
  await assert.rejects(recordRefund('rfnd_fixture',99,100),/wallet_refund_identity_conflict/);
  await assert.rejects(recordRefund('rfnd_second',5,104),/wallet_refund_total_exceeds_evidence/);
  assert.equal((await recordRefund('rfnd_second',5,105)).rows[0].state,'recorded');
  assert.deepEqual((await db.query('select review_reason,provider_payment_id from ai_wallet_recharges where id=$1',[other])).rows,
   [{review_reason:'other_review',provider_payment_id:null}]);
  assert.equal((await db.query('select count(*)::integer as n from ai_wallet_refund_events')).rows[0].n,2);
  assert.equal((await db.query("select count(*)::integer as n from ai_credit_ledger where brand_id='a'")).rows[0].n,1);
  await db.exec('set role authenticated');
  await assert.rejects(db.query('select * from ai_wallet_recharges'));
  await assert.rejects(db.query('select * from ai_wallet_refund_events'));
  await assert.rejects(recordRefund('rfnd_denied',1,106),/permission denied/);
  await assert.rejects(db.query(`select post_verified_wallet_recharge($1,'a','order_two',
   'pay_two',11800,'INR')`,[other]));
  await db.exec('reset role');
  console.log('PASS wallet recharge: tenant isolation, exact captured amount, single credit, replay and duplicate payment rollback');
  await db.query("insert into billing_subscriptions values($1,'a','owner-a'),($2,'b','owner-b')",[randomUUID(),randomUUID()]);
  const consentId=randomUUID(), replacementId=randomUUID();
  const request=async ({id=consentId,brand='a',owner='owner-a',currency='INR',net=50000,total=59000,cap=200000,version='wallet-auto-topup-v1'}={})=>
   (await db.query('select record_wallet_auto_topup_consent($1,$2,$3,$4,10000,$5,$6,1800,$7,$8,$9) as state',
    [id,brand,owner,currency,net,'qa-tax-v1',total,cap,version])).rows[0].state;
  let acceptedAt, expiresAt;
  const providerEvidenceFor=async id=>(await db.query(`select date_trunc('second',consented_at) as authorized,
    date_trunc('second',consented_at)+interval '1 day' as expires
    from ai_wallet_auto_topup_consents where id=$1`,[id])).rows[0];
  const bind=async ({id=consentId,brand='a',owner='owner-a',currency='INR',token='token_TestWallet',payment='pay_Registration',
    max=59000,authorized=acceptedAt,expires=expiresAt}={})=>
   (await db.query("select bind_verified_wallet_auto_topup_authorization($1,$2,$3,$4,'cust_TestWallet',$5,$6,$7,$8,$9) as state",
    [id,brand,owner,currency,token,payment,max,authorized,expires])).rows[0].state;
  const disable=async (id=consentId,owner='owner-a')=>(await db.query(
   "select disable_wallet_auto_topup($1,'a',$2) as state",[id,owner])).rows[0].state;
  const revoke=async ({owner='owner-a',token='token_TestWallet',cancelled=false}={})=>(await db.query(
   "select reconcile_wallet_mandate_revocation($1,'a',$2,'cust_TestWallet',$3,$4) as state",[consentId,owner,token,cancelled])).rows[0].state;
  const consentRows=async ()=>(await db.query('select * from ai_wallet_auto_topup_consents order by consented_at')).rows;
  assert.deepEqual(await consentRows(),[],'Auto Top-up starts off');
  await db.exec('set role authenticated');
  await assert.rejects(consentRows,/permission denied/);
  await assert.rejects(request(),/permission denied/);
  await assert.rejects(bind(),/permission denied/);
  await assert.rejects(revoke(),/permission denied/);
  await db.exec('set role service_role');
  await assert.rejects(request({owner:'owner-b'}),/query returned no rows/);
  await assert.rejects(request({cap:null}),/wallet_auto_topup_invalid_consent/);
  await assert.rejects(request({cap:0}),/wallet_auto_topup_invalid_consent/);
  await assert.rejects(request({net:9999}),/wallet_auto_topup_invalid_consent/);
  await assert.rejects(request({currency:'USD'}),/wallet_auto_topup_invalid_consent/);
  await assert.rejects(request({version:null}),/wallet_auto_topup_invalid_consent/);
  await assert.rejects(request({total:50000}),/wallet_auto_topup_consent_mismatch/);
  assert.equal(await request(),'recorded');
  ({authorized:acceptedAt,expires:expiresAt}=await providerEvidenceFor(consentId));
  await assert.rejects(db.query('update ai_wallet_auto_topup_consents set verified_at=now()'),/permission denied/);
  assert.equal((await consentRows())[0].verified_at,null,'consent alone never authorizes');
  assert.equal(await request(),'already_recorded');
  await assert.rejects(request({cap:199999}),/wallet_auto_topup_consent_conflict/);
  await assert.rejects(request({id:replacementId}),/wallet_auto_topup_consent_already_open/);
  await assert.rejects(bind({brand:'b',owner:'owner-b'}),/query returned no rows/);
  for(const evidence of [{currency:'USD'},{token:'sub_TestSubscription'},{max:58999},{expires:'infinity'},
   {expires:acceptedAt},{authorized:new Date(acceptedAt.getTime()-86400000)}]) {
   await assert.rejects(bind(evidence),/wallet_auto_topup_authorization_evidence_mismatch/);
  }
  assert.equal(await bind(),'verified');
  assert.equal(await bind(),'already_verified');
  await assert.rejects(revoke(),/wallet_auto_topup_revocation_evidence_mismatch/);
  await assert.rejects(bind({payment:'pay_OtherRegistration'}),/wallet_auto_topup_authorization_conflict/);
  await assert.rejects(disable(consentId,'owner-b'),/query returned no rows/);
  assert.equal(await disable(),'disabled');
  assert.equal(await disable(),'already_disabled');
  await assert.rejects(revoke({owner:'owner-b'}),/query returned no rows/);
  await assert.rejects(revoke({token:'token_Other'}),/wallet_auto_topup_revocation_evidence_mismatch/);
  assert.equal(await revoke(),'claimed');
  assert.equal(await revoke(),'pending');
  assert.equal((await consentRows())[0].provider_revoked_at,null);
  assert.equal(await revoke({cancelled:true}),'confirmed');
  assert.equal(await revoke(),'confirmed');
  assert.ok((await consentRows())[0].provider_revoked_at);
  await assert.rejects(bind(),/wallet_auto_topup_disabled/);
  assert.equal(await request({id:replacementId}),'recorded');
  const replacementEvidence=await providerEvidenceFor(replacementId);
  await assert.rejects(bind({id:replacementId,...replacementEvidence}),/duplicate key/);
  assert.equal(await disable(replacementId),'disabled');
  await assert.rejects(bind({id:replacementId,token:'token_Replacement',payment:'pay_Replacement'}),/wallet_auto_topup_disabled/);
  const snapshots=await consentRows();
  assert.equal(snapshots.length,2);
  assert.ok(snapshots[0].verified_at && snapshots[0].disabled_at);
  assert.equal(snapshots[1].verified_at,null);
  await db.exec('reset role');
  assert.equal((await db.query('select count(*)::integer as n from ai_credit_ledger')).rows[0].n,1,
   'consent and mandate evidence never create wallet credit');
  console.log('PASS wallet Auto Top-up: explicit consent, independent mandate, owner isolation, replay and disable');
  const fullRefund=(refundId,amount,cumulative)=>db.query(`select record_verified_wallet_refund(
   $1,'order_one','pay_one',$2,11800,$3,'INR',$4) as state`,[id,refundId,amount,cumulative]);
  const reverse=async ({brand='a',payment='pay_one',gross=11800}={})=>(await db.query(
   `select reverse_verified_full_wallet_recharge_refund($1,$2,'order_one',$3,'INR',$4,'stage-operator') as state`,
   [id,brand,payment,gross])).rows[0].state;
  const dispute=async ({dispute='disp_fixture',status='open',deducted=null,amount=11800,payment='pay_one'}={})=>(await db.query(
   `select record_verified_wallet_recharge_dispute($1,'order_one',$2,$3,11800,$4,'INR',$5,'chargeback',$6) as state`,
   [id,payment,dispute,amount,status,deducted])).rows[0].state;
  const recover=async ({ids=['rfnd_PartFirst','rfnd_PartSecond'],amounts=[10000,1800],brand='a',payment='pay_one'}={})=>(await db.query(
   `select recover_full_wallet_recharge_refund($1,$2,'order_one',$3,'INR',11800,'stage-operator',$4,$5) as state`,
   [id,brand,payment,ids,amounts])).rows[0].state;
  await db.exec('set role authenticated');
  await assert.rejects(recover(),/permission denied/);
  await db.exec('reset role');
  assert.equal(await recover({brand:'b'}),'not_found');
  await assert.rejects(recover({payment:'pay_wrong'}),/identity_mismatch/);
  await assert.rejects(recover({ids:['rfnd_PartFirst','rfnd_PartFirst']}),/incomplete_recovered_refunds/);
  await assert.rejects(recover({amounts:[10000,1700]}),/incomplete_recovered_refunds/);
  await db.exec('begin');
  assert.equal(await recover({ids:null,amounts:null}),'incomplete_processed_refunds');
  assert.deepEqual((await db.query('select review_required,review_reason from ai_wallet_recharges where id=$1',[id])).rows,
   [{review_required:true,review_reason:'verified_recharge_full_refund'}]);
  assert.equal((await db.query("select available_subpaise from ai_credit_accounts where brand_id='a'")).rows[0].available_subpaise,100000000);
  assert.equal(await dispute(),'recorded');
  assert.equal(await recover(),'dispute_requires_review');
  assert.equal((await db.query('select count(*)::int as count from ai_wallet_refund_events where recharge_id=$1',[id])).rows[0].count,2);
  await db.exec('rollback');
  await db.exec('begin');
  assert.equal((await fullRefund('rfnd_PartFirst',10000,11800)).rows[0].state,'recorded');
  await db.query("update ai_credit_accounts set available_subpaise=99999999 where brand_id='a'");
  assert.equal(await recover(),'insufficient_available_credit');
  await db.query("update ai_credit_accounts set available_subpaise=100000000 where brand_id='a'");
  assert.equal(await recover(),'reversed');
  assert.equal(await recover(),'already_reversed');
  assert.equal((await db.query('select count(*)::int as count from ai_wallet_recharge_refund_reversals')).rows[0].count,1);
  await db.exec('rollback');
  assert.equal(await reverse(),'review_required');
  assert.equal(await reverse({brand:'b'}),'not_found');
  assert.equal((await fullRefund('rfnd_PartFirst',10000,10000)).rows[0].state,'recorded');
  assert.equal(await reverse(),'incomplete_processed_refunds');
  assert.equal((await fullRefund('rfnd_PartSecond',1800,11800)).rows[0].state,'recorded');
  await assert.rejects(reverse({payment:'pay_wrong'}),/identity_mismatch/);
  await assert.rejects(reverse({gross:10000}),/identity_mismatch/);
  await db.exec('begin');
  assert.equal(await dispute({payment:'pay_wrong'}),'not_applicable');
  assert.equal(await dispute(),'recorded');
  assert.equal(await dispute(),'already_recorded');
  assert.equal(await dispute({status:'lost',deducted:10000}),'recorded');
  assert.equal(await reverse(),'dispute_requires_review');
  await db.exec('rollback');
  await db.query("update ai_credit_accounts set available_subpaise=99999999 where brand_id='a'");
  assert.equal(await reverse(),'insufficient_available_credit');
  await db.query("update ai_credit_accounts set available_subpaise=100000000 where brand_id='a'");
  await db.exec('set role authenticated');
  await assert.rejects(reverse(),/permission denied/);
  await assert.rejects(dispute(),/permission denied/);
  await db.exec('set role service_role');
  assert.equal(await reverse(),'reversed');
  assert.equal(await reverse(),'already_reversed');
  assert.equal((await fullRefund('rfnd_PartSecond',1800,11800)).rows[0].state,'already_recorded');
  assert.deepEqual((await db.query('select review_required,provider_payment_id from ai_wallet_recharges where id=$1',[id])).rows,
   [{review_required:false,provider_payment_id:'pay_one'}]);
  await db.exec('reset role');
  assert.equal((await db.query("select available_subpaise from ai_credit_accounts where brand_id='a'")).rows[0].available_subpaise,0);
  assert.deepEqual((await db.query('select entry_type,amount_subpaise from ai_credit_ledger where brand_id=$1 order by amount_subpaise desc',['a'])).rows,
   [{entry_type:'deposit',amount_subpaise:100000000},{entry_type:'refund',amount_subpaise:-100000000}]);
  assert.equal(await dispute(),'recorded','a later dispute reopens review without a second debit');
  assert.equal(await reverse(),'already_reversed');
  assert.equal((await db.query('select review_required from ai_wallet_recharges where id=$1',[id])).rows[0].review_required,true);
  assert.equal((await db.query('select count(*)::integer as n from ai_wallet_recharge_refund_reversals')).rows[0].n,1);
  console.log('PASS wallet refunds and disputes: exact gross evidence, one net reversal, overlap and no negative balance');

  const uncredited=randomUUID();
  const fresh=randomUUID();
  await db.query("insert into brands values('before-credit')");
  await db.query(`insert into ai_wallet_recharges (id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
   values($1,'before-credit','owner-a',10000,1800,11800,'order_Uncredited','order_created')`,[uncredited]);
  const close=async ({brand='before-credit',payment='pay_Uncredited',ids=['rfnd_UncreditedA','rfnd_UncreditedB'],amounts=[100,11700]}={})=>
   (await db.query(`select close_uncredited_wallet_recharge_refund($1,$2,'order_Uncredited',$3,'INR',11800,$4,$5) as state`,
   [uncredited,brand,payment,ids,amounts])).rows[0].state;
  await db.exec('set role authenticated');
  await assert.rejects(close(),/permission denied/);
  await db.exec('reset role');
  assert.equal(await close({brand:'a'}),'not_found');
  await assert.rejects(close({amounts:[100,11699]}),/incomplete_recovered_refunds/);
  await db.exec('begin');
  await db.query("select record_verified_wallet_refund($1,'order_Uncredited','pay_Other','rfnd_Other',11800,50,'INR',50)",[uncredited]);
  assert.equal(await close(),'review_required');
  assert.deepEqual((await db.query('select status,review_reason from ai_wallet_recharges where id=$1',[uncredited])).rows,
   [{status:'order_created',review_reason:'wallet_refund_payment_conflict'}]);
  await db.exec('rollback');
  await db.exec('begin');
  await db.query("select post_verified_wallet_recharge($1,'before-credit','order_Uncredited','pay_Uncredited',11800,'INR')",[uncredited]);
  assert.equal(await close({ids:null,amounts:null}),'incomplete_processed_refunds');
  assert.deepEqual((await db.query('select status,review_required from ai_wallet_recharges where id=$1',[uncredited])).rows,
   [{status:'paid',review_required:true}]);
  assert.equal(await close(),'review_required','a raced capture keeps its original credit for operator review');
  assert.equal((await db.query("select count(*)::int as count from ai_credit_ledger where brand_id='before-credit'")).rows[0].count,1);
  await db.query(`insert into ai_wallet_refund_events (provider_refund_id,recharge_id,provider_payment_id,amount_paise,currency)
   values('rfnd_Other',$1,'pay_Other',50,'INR')`,[uncredited]);
  const paidConflict=await db.query(`select reverse_verified_full_wallet_recharge_refund($1,'before-credit','order_Uncredited',
   'pay_Uncredited','INR',11800,'stage-operator') as state`,[uncredited]);
  assert.equal(paidConflict.rows[0].state,'review_required');
  await db.exec('rollback');
  assert.equal(await close({ids:null,amounts:null}),'incomplete_processed_refunds');
  assert.equal((await db.query("select record_verified_wallet_refund($1,'order_Uncredited','pay_Uncredited','rfnd_UncreditedA',11800,100,'INR',100) as state",[uncredited])).rows[0].state,'recorded');
  assert.equal(await close(),'closed');
  assert.equal(await close(),'already_closed');
  await assert.rejects(close({payment:'pay_Other'}),/identity_mismatch/);
  await assert.rejects(db.query("select post_verified_wallet_recharge($1,'before-credit','order_Uncredited','pay_Uncredited',11800,'INR')",[uncredited]),/Payment evidence mismatch/);
  assert.equal((await db.query("select count(*)::int as count from ai_credit_ledger where brand_id='before-credit'")).rows[0].count,0);
  await db.query(`insert into ai_wallet_recharges (id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,status)
   values($1,'before-credit','owner-a',10000,1800,11800,'intent')`,[fresh]);
  assert.equal((await db.query(`select record_verified_wallet_recharge_dispute($1,'order_Uncredited','pay_Uncredited',
   'disp_Later',11800,100,'INR','open','chargeback',null) as state`,[uncredited])).rows[0].state,'recorded');
  assert.deepEqual((await db.query('select status,review_required from ai_wallet_recharges where id=$1',[uncredited])).rows,
   [{status:'refunded',review_required:true}]);
  console.log('PASS full refund before credit: no ledger write, safe payment replay, replacement checkout and late dispute');

  await db.exec(`
    alter table brands add column is_active boolean not null default true;
    alter table billing_subscriptions add column plan_version text not null default 'starter-test-v1',
      add column paid_until timestamptz, add column review_required boolean not null default false,
      add column renewal_charge_review_required boolean not null default false,
      add column subscription_refund_review_required boolean not null default false;
    create function workspace_team_role(text,text) returns text language sql as
      $$ select 'owner' where $1='owner-b' and $2='b' or $1='owner-a' and $2='a' $$;
    create function billing_grace_eligible(text,text) returns boolean language sql as $$ select false $$;
    update billing_subscriptions set paid_until=now()+interval '1 day';
  `);
  for(const name of ['20261218205000_reserve_workspace_owner_recharge.sql','20261220173500_bind_manual_recharge_credit_units.sql']){
   await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
  }
  const reserveCredits=(id, {brand='b',actor='owner-b',units=500000,tax=1791}={})=>
   db.query(`select reserve_workspace_owner_credit_recharge($1,$2,$3,9950,$4,9950+$4::bigint,$5,
    'credit-recharge-inr-test-v1',1800) as state`,[brand,actor,id,tax,units]).then(result=>result.rows[0].state);
  const creditOrder=randomUUID();
  assert.deepEqual(await reserveCredits(creditOrder),{outcome:'incompatible_recharge_terms'});
  await db.exec("update billing_subscriptions set plan_version='credit-subscription-inr-v1' where brand_id='b'");
  assert.equal(await reserveCredits(creditOrder,{actor:'owner-a'}),null);
  await assert.rejects(reserveCredits(creditOrder,{units:500001}),/wallet_recharge_pricing_shape/);
  await assert.rejects(reserveCredits(creditOrder,{tax:1792}),/wallet_recharge_pricing_shape/);
  await db.exec("update billing_subscriptions set renewal_charge_review_required=true where brand_id='b'");
  assert.deepEqual(await reserveCredits(creditOrder),{outcome:'subscription_requires_review'});
  await db.exec("update billing_subscriptions set renewal_charge_review_required=false where brand_id='b'");
  assert.deepEqual((await db.query("select reserve_workspace_owner_recharge('b','owner-b',$1,10000,1800,11800) as state",
   [creditOrder])).rows[0].state,{outcome:'incompatible_recharge_terms'});
  await assert.rejects(db.query(`insert into ai_wallet_recharges
   (id,brand_id,owner_user_id,net_paise,tax_paise,total_paise) values($1,'b','owner-b',10000,1800,11800)`,
   [creditOrder]),/Incompatible credit recharge contract/);
  await db.exec('set role authenticated');
  await assert.rejects(reserveCredits(creditOrder),/permission denied/);
  await db.exec('set role service_role');
  assert.deepEqual(await reserveCredits(creditOrder),{outcome:'reserved'});
  const pendingCredits=await reserveCredits(randomUUID());
  assert.equal(pendingCredits.outcome,'existing');
  assert.equal(pendingCredits.recharge.id,creditOrder);
  await assert.rejects(db.query("update ai_wallet_recharges set credit_units=501000 where id=$1",[creditOrder]),/immutable/);
  await assert.rejects(db.query("insert into ai_credit_unit_ledger values($1,'manual_purchase',500000,null,now())",
   [creditOrder]),/permission denied/);
  await db.query("update ai_wallet_recharges set status='order_created',provider_order_id='order_Credits' where id=$1",[creditOrder]);
  await assert.rejects(db.query("update ai_wallet_recharges set status='paid',provider_payment_id='pay_Bypass' where id=$1",
   [creditOrder]),/matching ledger entry/);
  const postCredits=(brand='b',payment='pay_Credits',amount=11741,currency='INR')=>db.query(`select
   post_verified_wallet_recharge($1,$2,'order_Credits',$3,$4,$5) as state`,
   [creditOrder,brand,payment,amount,currency]).then(result=>result.rows[0].state);
  await assert.rejects(postCredits('a'),/Recharge not found/);
  await assert.rejects(postCredits('b','pay_Credits',9950),/Payment evidence mismatch/);
  await assert.rejects(postCredits('b','pay_Credits',11741,'USD'),/Payment evidence mismatch/);
  await assert.rejects(postCredits('b','pay_one'),/duplicate key/);
  assert.deepEqual((await db.query('select * from ai_credit_unit_ledger')).rows,[]);
  assert.equal(await postCredits(),'posted');
  assert.equal(await postCredits(),'already_posted');
  await assert.rejects(postCredits('b','pay_Replayed'),/Conflicting captured payment/);
  const movements=()=>db.query('select kind,units,operator_user_id from ai_credit_unit_ledger where recharge_id=$1 order by units desc',[creditOrder])
   .then(result=>result.rows);
  assert.deepEqual(await movements(),[{kind:'manual_purchase',units:500000,operator_user_id:null}]);
  assert.equal((await db.query("select count(*)::int as n from ai_credit_ledger where brand_id='b'")).rows[0].n,0);
  const refundCredits=(refundId,paise,cumulative)=>db.query(`select record_verified_wallet_refund(
   $1,'order_Credits','pay_Credits',$2,11741,$3,'INR',$4)`,[creditOrder,refundId,paise,cumulative]);
  const reverseCredits=()=>db.query(`select reverse_verified_full_wallet_recharge_refund(
   $1,'b','order_Credits','pay_Credits','INR',11741,'stage-operator') as state`,[creditOrder]).then(result=>result.rows[0].state);
  await refundCredits('rfnd_CreditPartial',1000,1000);
  assert.equal(await reverseCredits(),'incomplete_processed_refunds');
  await refundCredits('rfnd_CreditRest',10741,11741);
  assert.equal(await reverseCredits(),'reversed');
  assert.equal(await reverseCredits(),'already_reversed');
  assert.deepEqual(await movements(),[
   {kind:'manual_purchase',units:500000,operator_user_id:null},
   {kind:'manual_purchase_refund',units:-500000,operator_user_id:'stage-operator'}
  ]);
  await assert.rejects(db.query("delete from ai_credit_unit_ledger where recharge_id=$1",[creditOrder]),/permission denied/);
  await db.exec('set role authenticated');
  await assert.rejects(movements(),/permission denied/);
  await db.exec('reset role');
  console.log('PASS quantity-based recharge intent, verified exact units, immutable terms, capture and refund replay');

 }finally{await db.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
