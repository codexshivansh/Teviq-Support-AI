const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { INR_PREPAID_RATE_SUBPAISE_PER_MILLION, SUBPAISE_PER_PAISE } = require('../services/walletPricing.service');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema teviq_billing_private;
      create table brands(id text primary key); insert into brands values('a'),('b');
      create table billing_subscriptions(id uuid primary key,brand_id text,plan_version text,access_started_at timestamptz,trial_ends_at timestamptz);
      create table billing_subscription_payments(subscription_id uuid,payment_id text primary key,period_start timestamptz,period_end timestamptz);
      create function billing_channel_allowed(text,text) returns boolean language sql as $$select true$$;`);
    for (const file of ['0027_add_ai_trial_usage.sql','0031_add_ai_access_modes.sql',
      '0037_add_internal_ai_access.sql','0064_wallet_usage_foundation.sql',
      '0065_subscription_usage_cycles.sql','0066_atomic_funded_ai_usage.sql',
      '0067_prevent_trial_wallet_spend.sql',
      '0068_reconcile_unknown_funded_usage.sql',
      '0069_prioritize_released_included_tokens.sql', '20261217184200_record_funded_groq_provider_receipts.sql',
      '20261217195247_reconcile_stale_funded_ai_usage.sql','20261217214936_recover_funded_groq_receipts.sql',
      '20261220123624_funded_groq_cost_evidence.sql']) {
      await db.exec(fs.readFileSync(`supabase/migrations/${file}`, 'utf8'));
    }
    await db.exec(`insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,
      max_calls_per_day,max_tokens_per_day) values('a',true,'paid',now()-interval '1 hour',now()+interval '3 days',10,1000)`);
    await db.query(`insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
      values($1,'a',now()-interval '1 hour',now()+interval '3 days',100)`, [randomUUID()]);
    const reserve = (id,tokens) => db.query(`select reserve_funded_ai_usage($1,'a','widget','model',$2,10000,1000000) as state`,[id,tokens]);
    assert.equal((await reserve(randomUUID(),80)).rows[0].state,'allowed');
    await assert.rejects(reserve(randomUUID(),30),/insufficient_credit/);
    assert.equal((await db.query(`select count(*)::int as n from ai_usage_events`)).rows[0].n,1,
      'rejected wallet reservation rolls back daily usage');
    await db.query(`select post_wallet_credit($1,'a','captured-test',100)`, [randomUUID()]);
    await db.exec("update ai_trial_limits set access_mode='trial' where brand_id='a'");
    await assert.rejects(reserve(randomUUID(),30),/included_limit/);
    await db.exec("update ai_trial_limits set access_mode='paid' where brand_id='a'");
    const id=randomUUID();
    assert.equal((await reserve(id,30)).rows[0].state,'allowed');
    assert.equal((await db.query('select settle_funded_ai_usage($1,10,15,25) as state',[id])).rows[0].state,'settled');
    assert.equal((await db.query('select settle_funded_ai_usage($1,10,15,25) as state',[id])).rows[0].state,'already_settled');
    assert.deepEqual((await db.query(`select available_subpaise,reserved_subpaise from ai_credit_accounts where brand_id='a'`)).rows[0],
      {available_subpaise:95,reserved_subpaise:0});
    const unknownId=randomUUID();
    assert.equal((await reserve(unknownId,10)).rows[0].state,'allowed');
    assert.equal((await db.query('select settle_funded_ai_usage($1,null,null,null) as state',[unknownId])).rows[0].state,'unknown');
    assert.equal((await db.query(`select reserved_subpaise from ai_credit_accounts where brand_id='a'`)).rows[0].reserved_subpaise,10);
    assert.equal((await db.query(`select reconcile_unknown_funded_usage($1,0,0,0,'groq-no-charge-123','operator') as state`,[unknownId])).rows[0].state,'settled');
    assert.equal((await db.query(`select reconcile_unknown_funded_usage($1,0,0,0,'groq-no-charge-123','operator') as state`,[unknownId])).rows[0].state,'already_reconciled');
    await assert.rejects(db.query(`select reconcile_unknown_funded_usage($1,0,0,1,'different-proof','operator')`,[unknownId]));
    assert.equal((await db.query(`select reserved_subpaise from ai_credit_accounts where brand_id='a'`)).rows[0].reserved_subpaise,0);
    // Check the real commercial INR rate against the same ledger unit used
    // by verified recharge posting, not a conveniently scaled fixture rate.
    await db.exec(`insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,
      max_calls_per_day,max_tokens_per_day) values('b',true,'paid',now()-interval '1 hour',now()+interval '3 days',10,2000)`);
    await db.query(`insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
      values($1,'b',now()-interval '1 hour',now()+interval '3 days',0)`, [randomUUID()]);
    const deposited = 10000 * SUBPAISE_PER_PAISE; // ₹100
    await db.query(`select post_wallet_credit($1,'b','inr-rate-fixture', $2)`, [randomUUID(), deposited]);
    const priced = randomUUID();
    assert.equal((await db.query(`select reserve_funded_ai_usage($1,'b','widget','model',1000,10000,$2) as state`,
      [priced, INR_PREPAID_RATE_SUBPAISE_PER_MILLION])).rows[0].state, 'allowed');
    assert.deepEqual((await db.query(`select available_subpaise,reserved_subpaise from ai_credit_accounts where brand_id='b'`)).rows[0],
      { available_subpaise: deposited - 199000, reserved_subpaise: 199000 });
    assert.equal((await db.query('select settle_funded_ai_usage($1,800,50,850) as state',[priced])).rows[0].state,'settled');
    assert.deepEqual((await db.query(`select available_subpaise,reserved_subpaise from ai_credit_accounts where brand_id='b'`)).rows[0],
      { available_subpaise: deposited - 169150, reserved_subpaise: 0 });
    assert.equal((await db.query(`select amount_subpaise from ai_credit_ledger where reservation_id=$1`,[priced])).rows[0].amount_subpaise,-169150);
    const held = randomUUID();
    assert.equal((await reserve(held,20)).rows[0].state,'allowed');
    const settleReceipt = (reservation, requestId) => db.query(`select settle_funded_groq_usage(
      $1,20,1,21,$2,'chatcmpl-testOverrun',200) as state`, [reservation,requestId]);
    assert.equal((await settleReceipt(held,'req_testOverrun')).rows[0].state, 'review_required');
    assert.equal((await settleReceipt(held,'req_testOverrun')).rows[0].state, 'review_required');
    await assert.rejects(settleReceipt(held,'req_conflictingReceipt'), /Conflicting Groq receipt/);
    assert.deepEqual((await db.query(`select r.status,r.actual_tokens,e.status as daily_status,p.total_tokens as provider_tokens
      from ai_wallet_reservations r join ai_usage_events e on e.id=r.id join ai_groq_request_receipts p on p.reservation_id=r.id
      where r.id=$1`, [held])).rows[0], {status:'unknown',actual_tokens:null,daily_status:'unknown',provider_tokens:21});
    const another = randomUUID();
    assert.equal((await reserve(another,5)).rows[0].state,'allowed');
    await assert.rejects(settleReceipt(another,'req_testOverrun'), /unique constraint/);
    assert.equal((await db.query('select status from ai_wallet_reservations where id=$1',[another])).rows[0].status,'reserved');

    await db.exec(fs.readFileSync('supabase/migrations/20261221170220_reserve_groq_cross_rail_identities.sql', 'utf8'));
    const identity = async id => (await db.query(`select funding_rail,provider_request_id,completion_id
      from teviq_billing_private.groq_receipt_identities where reservation_id=$1`, [id])).rows[0];
    const seedRegionalIdentity = (reservation, request, completion) => db.query(`insert into teviq_billing_private.groq_receipt_identities
      (reservation_id,funding_rail,provider_request_id,completion_id) values ($1,'regional',$2,$3)`, [reservation,request,completion]);
    assert.deepEqual(await identity(held), {
      funding_rail:'legacy_wallet',provider_request_id:'req_testOverrun',completion_id:'chatcmpl-testOverrun'
    });
    await assert.rejects(seedRegionalIdentity(randomUUID(),'req_testOverrun','chatcmpl-uniqueRegional'), /unique constraint/);
    await assert.rejects(seedRegionalIdentity(randomUUID(),'req_uniqueRegional','chatcmpl-testOverrun'), /unique constraint/);
    await assert.rejects(seedRegionalIdentity(held,'req_uniqueRegional','chatcmpl-uniqueRegional'), /unique constraint/);
    const regional = randomUUID();
    await seedRegionalIdentity(regional,'req_claimedRegional','chatcmpl-claimedRegional');
    for (const [request, completion] of [
      ['req_claimedRegional','chatcmpl-uniqueLegacy'],
      ['req_uniqueLegacy','chatcmpl-claimedRegional']
    ]) {
      await assert.rejects(db.query(`select queue_funded_groq_receipt($1,2,1,3,$2,$3,200)`,
        [another,request,completion]), /unique constraint/);
      assert.equal((await db.query('select count(*)::int as n from ai_groq_request_receipts where reservation_id=$1',[another])).rows[0].n,0);
      assert.equal(await identity(another),undefined);
    }
    assert.equal((await db.query('select status from ai_wallet_reservations where id=$1',[another])).rows[0].status,'reserved');
    assert.deepEqual(await identity(regional), {
      funding_rail:'regional',provider_request_id:'req_claimedRegional',completion_id:'chatcmpl-claimedRegional'
    });
    assert.equal((await db.query(`select has_table_privilege('service_role',
      'teviq_billing_private.groq_receipt_identities','select,insert,update,delete') as allowed`)).rows[0].allowed,false);
    await assert.rejects(db.query(`update ai_groq_request_receipts set completion_id='chatcmpl-reassigned'
      where reservation_id=$1`,[held]), /Groq receipt identity is immutable/);
    const reconcile = (reservation, brand, prompt, completion, total, evidence = 'groq-case-stale-001') =>
      db.query(`select reconcile_funded_ai_usage($1,$2,$3,$4,$5,$6,'clerk-operator-test') as state`,
        [reservation, brand, prompt, completion, total, evidence]);
    await assert.rejects(reconcile(held, 'a', 0, 0, 0), /conflicts with recorded Groq usage/);
    await assert.rejects(reconcile(held, 'a', 20, 1, 21), /Provider usage exceeds reservation/);
    assert.equal((await db.query('select status from ai_wallet_reservations where id=$1',[held])).rows[0].status,'unknown');

    const stale = randomUUID();
    await db.query(`select reserve_funded_ai_usage($1,'b','widget','model',700,10000,$2)`,
      [stale, INR_PREPAID_RATE_SUBPAISE_PER_MILLION]);
    await assert.rejects(reconcile(stale, 'b', 500, 120, 620), /still in flight/);
    await db.query(`update ai_wallet_reservations set created_at = now()-interval '6 minutes' where id=$1`, [stale]);
    await assert.rejects(reconcile(stale, 'b', 500, 120, 620), /still in flight/);
    await db.query(`update ai_usage_events set created_at = now()-interval '6 minutes' where id=$1`, [stale]);
    await assert.rejects(reconcile(stale, 'a', 500, 120, 620), /Unknown funded reservation/);
    await assert.rejects(reconcile(stale, 'b', 500, 120, 620, '        '), /Verified reconciliation evidence required/);
    assert.equal((await reconcile(stale, 'b', 500, 120, 620)).rows[0].state, 'settled');
    assert.equal((await reconcile(stale, 'b', 500, 120, 620)).rows[0].state, 'already_reconciled');
    await assert.rejects(reconcile(stale, 'b', 501, 119, 620), /Conflicting usage reconciliation/);
    assert.deepEqual((await db.query(`select e.status,e.total_tokens,r.actual_tokens,a.operator_user_id,
      (select sum(amount_subpaise)::int from ai_credit_ledger where reservation_id=r.id) as debit
      from ai_usage_events e join ai_wallet_reservations r on r.id=e.id
      join ai_usage_reconciliations a on a.reservation_id=r.id where r.id=$1`, [stale])).rows[0],
    { status: 'completed', total_tokens: 620, actual_tokens: 620, operator_user_id: 'clerk-operator-test', debit: -123380 });
    assert.deepEqual((await db.query(`select available_subpaise,reserved_subpaise from ai_credit_accounts where brand_id='b'`)).rows[0],
      { available_subpaise: deposited - 169150 - 123380, reserved_subpaise: 0 });
    assert.equal((await db.query('select settle_funded_ai_usage($1,null,null,null) as state',[stale])).rows[0].state, 'already_settled');
    await assert.rejects(db.query(`select settle_funded_groq_usage($1,510,110,620,'req_testLateConflict',null,200)`, [stale]), /Conflicting settlement/);
    assert.equal((await db.query('select count(*)::int as n from ai_groq_request_receipts where reservation_id=$1',[stale])).rows[0].n, 0);
    assert.equal((await db.query(`select settle_funded_groq_usage($1,500,120,620,'req_testLateMatch',null,200) as state`, [stale])).rows[0].state,
      'already_settled');
    assert.deepEqual(await identity(stale), {
      funding_rail:'legacy_wallet',provider_request_id:'req_testLateMatch',completion_id:null
    });

    assert.equal((await db.query('select settle_funded_ai_usage($1,null,null,null) as state',[another])).rows[0].state, 'unknown');
    assert.equal((await db.query('select settle_funded_ai_usage($1,1,2,3) as state',[another])).rows[0].state, 'settled');
    assert.equal((await db.query('select status from ai_usage_events where id=$1',[another])).rows[0].status, 'completed');
    const recover = async () => (await db.query('select recover_funded_groq_receipts() as result')).rows[0].result;
    const ready = id => db.query(`update ai_groq_request_receipts set next_settlement_attempt_at=now()-interval '1 minute'
      where reservation_id=$1`,[id]);
    const age = async id => {
      await db.query("update ai_wallet_reservations set created_at=now()-interval '6 minutes' where id=$1",[id]);
      await db.query("update ai_usage_events set created_at=now()-interval '6 minutes' where id=$1",[id]);
    };
    const dbFailure = active => db.exec(active
      ? `create trigger test_account_failure before update on ai_credit_accounts
          for each row execute function test_account_failure()`
      : 'drop trigger test_account_failure on ai_credit_accounts');
    await db.exec(`create function test_account_failure() returns trigger language plpgsql as $$
      begin raise exception 'Test accounting failure'; end $$`);
    const deferredId = randomUUID();
    await db.query(`select reserve_funded_ai_usage($1,'b','whatsapp','model',100,10000,$2)`,
      [deferredId,INR_PREPAID_RATE_SUBPAISE_PER_MILLION]);
    const exactReceipt = [deferredId,30,12,42,'req_deferralExact','chatcmpl-deferralExact',200];
    const settlement = 'select settle_funded_groq_usage($1,$2,$3,$4,$5,$6,$7) as state';
    const fallback = 'select queue_funded_groq_receipt($1,$2,$3,$4,$5,$6,$7) as state';
    const storeCostEvidence = 'select record_funded_groq_usage_with_cost_evidence($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as state';
    const withCost = [...exactReceipt, 'openai/gpt-oss-20b', 24, false];
    const readCost = async id => (await db.query('select response_model,cached_prompt_tokens from ai_groq_request_receipts where reservation_id=$1',[id])).rows[0];
    await assert.rejects(db.query(storeCostEvidence,[...exactReceipt,'openai/gpt-oss-20b',31,false]), /Invalid Groq cost evidence/);
    await assert.rejects(db.query(storeCostEvidence,[...exactReceipt,'openai/gpt-oss-20b',24,null]), /Invalid Groq cost evidence/);
    assert.equal(await readCost(deferredId), undefined);
    await dbFailure(true);
    assert.equal((await db.query(storeCostEvidence,withCost)).rows[0].state,'settlement_pending');
    assert.equal((await db.query(storeCostEvidence,[...withCost.slice(0,9),true])).rows[0].state,'settlement_pending');
    assert.equal((await db.query(fallback,exactReceipt)).rows[0].state,'settlement_pending');
    await assert.rejects(db.query(storeCostEvidence,[...exactReceipt,'openai/gpt-oss-20b',23,true]), /Conflicting Groq cost evidence/);
    await assert.rejects(db.query(storeCostEvidence,[...exactReceipt,'different-model',24,true]), /Conflicting Groq cost evidence/);
    assert.deepEqual(await readCost(deferredId), {response_model:'openai/gpt-oss-20b',cached_prompt_tokens:24});
    const snapshot = async id => (await db.query(`select w.status,e.status as daily_status,p.total_tokens,
      p.settlement_recovery_attempts as attempts,p.next_settlement_attempt_at is not null as queued,
      (select coalesce(sum(amount_subpaise),0)::int from ai_credit_ledger where reservation_id=w.id) as debit
      from ai_wallet_reservations w join ai_usage_events e on e.id=w.id
      join ai_groq_request_receipts p on p.reservation_id=w.id where w.id=$1`,[id])).rows[0];
    assert.deepEqual(await snapshot(deferredId),
      {status:'reserved',daily_status:'reserved',total_tokens:42,attempts:0,queued:true,debit:0});
    await assert.rejects(db.query(fallback,[deferredId,29,13,42,'req_deferralExact','chatcmpl-deferralExact',200]),
      /Conflicting Groq receipt/);
    assert.deepEqual(await recover(), {checked:0,recovered:0,pending:1,errors:0}, 'fresh job stays queued');
    await age(deferredId);
    await ready(deferredId);
    assert.deepEqual(await recover(),{checked:1,recovered:0,pending:1,errors:1});
    assert.deepEqual(await recover(),{checked:0,recovered:0,pending:1,errors:0},'failed job backs off');
    await dbFailure(false);
    await ready(deferredId);
    assert.deepEqual(await recover(),{checked:1,recovered:1,pending:0,errors:0});
    assert.deepEqual(await recover(),{checked:0,recovered:0,pending:0,errors:0});
    assert.equal((await db.query(settlement,exactReceipt)).rows[0].state,'already_settled');
    assert.equal((await db.query(fallback,exactReceipt)).rows[0].state,'already_settled');
    assert.equal((await db.query(storeCostEvidence,withCost)).rows[0].state,'already_settled');
    assert.deepEqual(await readCost(deferredId), {response_model:'openai/gpt-oss-20b',cached_prompt_tokens:24});
    assert.deepEqual(await snapshot(deferredId),
      {status:'settled',daily_status:'completed',total_tokens:42,attempts:1,queued:false,debit:-8358});
    assert.deepEqual((await db.query(`select evidence_reference,operator_user_id from ai_usage_reconciliations
      where reservation_id=$1 and brand_id='b'`,[deferredId])).rows[0],
    {evidence_reference:'groq-receipt:chatcmpl-deferralExact',operator_user_id:'automated-groq-recovery'});

    const exhaustedId = randomUUID();
    await db.query(`select reserve_funded_ai_usage($1,'b','instagram','model',100,10000,$2)`,
      [exhaustedId,INR_PREPAID_RATE_SUBPAISE_PER_MILLION]);
    await age(exhaustedId);
    const exhaustedReceipt = [exhaustedId,30,10,40,'req_exhaustedReceipt','chatcmpl-exhaustedReceipt',200];
    await assert.rejects(db.query(fallback,[...exhaustedReceipt.slice(0,6),500]), /Verified Groq completion required/);
    assert.equal((await db.query(fallback,[exhaustedId,95,10,105,'req_exhaustedReceipt','chatcmpl-exhaustedReceipt',200]))
      .rows[0].state,'review_required');
    assert.equal((await snapshot(exhaustedId)).queued,false,'excess provider usage must stay held');

    const retryLimitId = randomUUID();
    await db.query(`select reserve_funded_ai_usage($1,'b','instagram','model',100,10000,$2)`,
      [retryLimitId,INR_PREPAID_RATE_SUBPAISE_PER_MILLION]);
    const retryLimitReceipt = [retryLimitId,30,10,40,'req_retryLimitReceipt','chatcmpl-retryLimitReceipt',200];
    await age(retryLimitId);
    await db.query(fallback,retryLimitReceipt);
    await dbFailure(true);
    for(let attempt=1;attempt<=5;attempt++){
      await ready(retryLimitId);
      assert.deepEqual(await recover(), {checked:1,recovered:0,pending:attempt===5 ? 0 : 1,errors:1});
    }
    assert.equal((await db.query(fallback,retryLimitReceipt)).rows[0].state,'settlement_review_required');
    assert.deepEqual(await snapshot(retryLimitId),
      {status:'reserved',daily_status:'reserved',total_tokens:40,attempts:5,queued:false,debit:0});
    await dbFailure(false);
    assert.equal((await db.query('select status from ai_wallet_reservations where id=$1',[held])).rows[0].status,'unknown');
    assert.equal((await db.query(`select has_function_privilege('service_role',
      'public.record_funded_groq_receipt(uuid,integer,integer,integer,text,text,integer)','execute') as allowed`)).rows[0].allowed,false);

    await db.exec('set role authenticated');
    await assert.rejects(reserve(randomUUID(),1));
    await assert.rejects(settleReceipt(held,'req_testOverrun'), /permission denied/);
    await assert.rejects(db.query('select * from ai_groq_request_receipts'), /permission denied/);
    await assert.rejects(db.query(fallback,exactReceipt), /permission denied/);
    await assert.rejects(db.query(storeCostEvidence,withCost), /permission denied/);
    await assert.rejects(recover(), /permission denied/);
    await assert.rejects(reconcile(stale, 'b', 500, 120, 620), /permission denied/);
    await db.exec('reset role');
    console.log('PASS Groq identities bootstrap legacy receipts and reject cross-rail request and completion reuse');
    console.log('PASS Groq receipt recovery preserves failed evidence, fences reruns and settles once');
    console.log('PASS funded reservation shares daily gate, rejects unfunded calls atomically and settles once');
  } finally { await db.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
