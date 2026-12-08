const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table brands(id text primary key); insert into brands values('a'),('b');
      create table billing_subscriptions(id uuid primary key,brand_id text unique,owner_user_id text,
        plan_version text,access_started_at timestamptz,trial_ends_at timestamptz,
        paid_until timestamptz,cancel_requested_at timestamptz,cancelled_at timestamptz,
        review_required boolean not null default false,provider_status text,
        last_checked_at timestamptz,features jsonb);
      create table billing_subscription_payments(subscription_id uuid,payment_id text primary key,
        period_start timestamptz,period_end timestamptz);
      create function billing_channel_allowed(p_brand text,p_channel text)
        returns boolean language plpgsql as $$begin return exists(select 1 from public.ai_trial_limits
        where brand_id=p_brand and enabled and access_mode='paid'
          and starts_at<=now() and ends_at>now()); end $$;`);
    for (const name of ['0027_add_ai_trial_usage.sql','0031_add_ai_access_modes.sql',
      '0037_add_internal_ai_access.sql','0064_wallet_usage_foundation.sql',
      '0065_subscription_usage_cycles.sql','0066_atomic_funded_ai_usage.sql',
      '0067_prevent_trial_wallet_spend.sql','0068_reconcile_unknown_funded_usage.sql',
      '0069_prioritize_released_included_tokens.sql','0072_verified_renewal_grace.sql',
      '0073_exclude_funded_usage_from_cycle_backfill.sql',
      '0074_atomic_additional_usage_caps.sql','0075_spending_policy_audit.sql',
      '0076_verified_wallet_recharges.sql','0077_wallet_recharge_review.sql',
      '0078_freeze_disputed_prepaid_spend.sql',
      '0080_auditable_funded_usage_split.sql','20261208015307_share_wallet_spending_capacity.sql',
      '20261208062215_record_wallet_usage_alerts.sql','20261208062751_record_wallet_funding_blocks.sql']) {
      await db.exec(fs.readFileSync(`supabase/migrations/${name}`, 'utf8'));
    }
    const subscriptionId = randomUUID();
    const cycleId = randomUUID();
    const due = new Date(Date.now() - 3600000).toISOString();
    await db.query(`insert into billing_subscriptions(id,brand_id,plan_version,access_started_at,
      trial_ends_at,paid_until,provider_status,last_checked_at,features)
      values($1,'a','starter-test-v1',now()-interval '32 days',now()-interval '31 days',
      $2,'pending',now(),'["widget","whatsapp","instagram"]')`, [subscriptionId,due]);
    await db.query(`insert into ai_usage_cycles(id,brand_id,subscription_id,period_start,
      period_end,included_allowance,cycle_kind,source_payment_id)
      values($1,'a',$2,$3::timestamptz-interval '30 days',$3,100,'paid','pay-old')`,
    [cycleId,subscriptionId,due]);
    await db.query(`insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,
      ends_at,max_calls_per_day,max_tokens_per_day)
      values('a',true,'paid',now()-interval '31 days',$1,50,5000)`,[due]);
    await db.query("select post_wallet_credit($1,'a','verified-credit',100)", [randomUUID()]);
    assert.equal((await db.query("select billing_grace_eligible('a','instagram') as allowed")).rows[0].allowed,true);
    assert.equal((await db.query("select reserve_ai_usage($1,'a','widget','model',80,10000) as state",
      [randomUUID()])).rows[0].state,'paid_access_inactive', 'unfunded legacy path stays closed');

    const id = randomUUID();
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','instagram','model',80,10000,1000000) as state`,
      [id])).rows[0].state,'allowed');
    const reservation = (await db.query('select included_reserved,credit_reserved_subpaise,grace_reservation from ai_wallet_reservations where id=$1',[id])).rows[0];
    assert.deepEqual(reservation,{included_reserved:0,credit_reserved_subpaise:80,grace_reservation:true});
    assert.equal((await db.query('select settle_funded_ai_usage($1,10,10,20) as state',[id])).rows[0].state,'settled');
    assert.deepEqual((await db.query(`select included_tokens_used,prepaid_tokens_used,
      credit_spent_subpaise from ai_wallet_reservations where id=$1`,[id])).rows[0],
      {included_tokens_used:0,prepaid_tokens_used:20,credit_spent_subpaise:20});
    assert.equal((await db.query('select settle_funded_ai_usage($1,10,10,20) as state',[id])).rows[0].state,'already_settled');
    assert.equal((await db.query("select included_used from ai_usage_cycles where brand_id='a'")).rows[0].included_used,0);
    assert.equal((await db.query("select available_subpaise from ai_credit_accounts where brand_id='a'")).rows[0].available_subpaise,80);
    await db.query("select update_ai_spending_caps('a','owner-a',25,25,'Asia/Kolkata')");
    const spendingCapacity=async()=>{
      const row=(await db.query(`select c.daily_remaining::text,c.cycle_remaining::text,c.daily_reset_at
        from ai_usage_cycles u cross join lateral wallet_spending_capacity('a',u.id) c where u.brand_id='a' and u.period_end=$1`,[due])).rows[0];
      assert.ok(row.daily_reset_at.getTime()>Date.now());
      return [row.daily_remaining,row.cycle_remaining];
    };
    assert.deepEqual(await spendingCapacity(),['5','5']);
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','widget','model',6,10000,1000000) as state`,
      [randomUUID()])).rows[0].state,'daily_spending_cap');
    const cappedId=randomUUID();
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','widget','model',5,10000,1000000) as state`,
      [cappedId])).rows[0].state,'allowed');
    assert.deepEqual(await spendingCapacity(),['0','0']);
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','whatsapp','model',1,10000,1000000) as state`,
      [randomUUID()])).rows[0].state,'daily_spending_cap');
    assert.equal((await db.query('select settle_funded_ai_usage($1,1,1,2) as state',[cappedId])).rows[0].state,'settled');
    assert.deepEqual(await spendingCapacity(),['3','3']);
    assert.deepEqual((await db.query(`select included_tokens_used,prepaid_tokens_used,
      credit_spent_subpaise from ai_wallet_reservations where id=$1`,[cappedId])).rows[0],
      {included_tokens_used:0,prepaid_tokens_used:2,credit_spent_subpaise:2});
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','whatsapp','model',3,10000,1000000) as state`,
      [randomUUID()])).rows[0].state,'allowed','settlement refund restores cap headroom');
    await db.query("select update_ai_spending_caps('a','owner-a',100,24,'Asia/Kolkata')");
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'a','instagram','model',1,10000,1000000) as state`,
      [randomUUID()])).rows[0].state,'cycle_spending_cap');
    assert.deepEqual((await db.query("select kind,cycle_id from ai_wallet_usage_alerts order by kind")).rows,[
      {kind:'cycle_spending_cap',cycle_id:cycleId},
      {kind:'daily_spending_cap',cycle_id:cycleId}
    ],'grace funding alerts bind to the previous verified cycle');
    const paidEnd = new Date(Date.parse(due) + 30 * 86400000).toISOString();
    await db.query(`insert into billing_subscription_payments(subscription_id,payment_id,period_start,period_end)
      values($1,'pay-renewed',$2,$3)`,[subscriptionId,due,paidEnd]);
    const renewedCycle=(await db.query(`select record_subscription_usage_cycle($1,'pay-renewed') as id`,
      [subscriptionId])).rows[0].id;
    assert.equal((await db.query('select included_used from ai_usage_cycles where id=$1',[renewedCycle])).rows[0].included_used,0,
      'already paid grace usage must not also reduce new included tokens');
    await db.query("update ai_spending_policies set daily_cap_subpaise=null,cycle_cap_subpaise=null where brand_id='a'");
    await db.query('update ai_usage_cycles set included_allowance=20 where id=$1',[renewedCycle]);
    await db.query("update ai_trial_limits set ends_at=now()+interval '29 days' where brand_id='a'");
    await db.query("update billing_subscriptions set paid_until=now()+interval '29 days',provider_status='active' where id=$1",[subscriptionId]);
    const mixedId=randomUUID();
    assert.equal((await db.query("select reserve_wallet_usage($1,'a','widget','model',40,1000000) as state",[mixedId])).rows[0].state,'allowed');
    assert.equal((await db.query('select settle_wallet_usage($1,30) as state',[mixedId])).rows[0].state,'settled');
    assert.deepEqual((await db.query(`select included_tokens_used,prepaid_tokens_used,
      credit_spent_subpaise from ai_wallet_reservations where id=$1`,[mixedId])).rows[0],
      {included_tokens_used:20,prepaid_tokens_used:10,credit_spent_subpaise:10});
    await db.query('update ai_usage_cycles set included_allowance=1000000 where id=$1',[renewedCycle]);
    await db.query(`insert into ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,
      tax_paise,total_paise,provider_order_id,provider_payment_id,status,review_required)
      values($1,'a','owner-a',10000,1800,11800,'order_disputed','pay_disputed','paid',true)`,[randomUUID()]);
    await db.query("select update_ai_spending_caps('a','owner-a',0,0,'Asia/Kolkata')");
    assert.equal((await db.query("select count(*)::integer as n from ai_spending_policy_audit where brand_id='a' and actor_user_id='owner-a'")).rows[0].n,3);
    await db.query("update ai_trial_limits set ends_at=now()+interval '29 days' where brand_id='a'");
    await db.query("update billing_subscriptions set paid_until=now()+interval '29 days',provider_status='active' where id=$1",[subscriptionId]);
    const includedOnly=(await db.query(`select reserve_wallet_usage($1,'a','widget','model',5,1000000) as state`,
      [randomUUID()])).rows[0].state;
    assert.equal(includedOnly,'allowed','included tokens are exempt from additional spending caps');
    await db.query("select update_ai_spending_caps('a','owner-a',null,null,'Asia/Kolkata')");
    await assert.rejects(db.query(`select reserve_wallet_usage($1,'a','widget','model',1000000,1000000)`,
      [randomUUID()]),/wallet_review_hold/);
    await db.query('update ai_trial_limits set ends_at=$1 where brand_id=$2',[due,'a']);

    await db.query(`update billing_subscriptions set paid_until=now()-interval '49 hours' where id=$1`,[subscriptionId]);
    assert.equal((await db.query("select billing_grace_eligible('a','widget') as allowed")).rows[0].allowed,false);
    assert.notEqual((await db.query(`select reserve_funded_ai_usage($1,'a','widget','model',10,10000,1000000) as state`,
      [randomUUID()])).rows[0].state,'allowed');
    await db.query(`update billing_subscriptions set paid_until=$2,cancel_requested_at=now() where id=$1`,[subscriptionId,due]);
    assert.equal((await db.query("select billing_grace_eligible('a','widget') as allowed")).rows[0].allowed,false);
    await db.exec('set role authenticated');
    await assert.rejects(db.query("select billing_grace_eligible('a','widget')"));
    await db.exec('reset role');
    console.log('PASS verified renewal grace: prepaid only, daily safety, 48-hour expiry, cancellation and RPC isolation');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
