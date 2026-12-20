const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const express = require('express');
const clerkMetadata = require('../services/clerkMetadata.service');
const billing = require('../services/subscriptionBilling.service');
const webhooks = require('../services/paidUpgradeWebhook.service');
const { stagingEnabled, createRecoveryWorker } = require('../services/paidUpgradeRecoveryWorker.service');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { prepare, preparePredecessorHold, verifyAuthorization, verifyProviderAuthorization, prepareProration, verifyProrationCapture,
  authorizationSession, prorationCheckoutUrl, abort, applyVerifiedUpgrade, recover, recoverClaimedUpgrade } = require('../services/paidUpgradeMandate.service');

const quoteId = randomUUID();
const subscriptionId = randomUUID();
const owner = { brandId: 'upgrade-qa', userId: 'owner', quoteId };
const now = Math.floor(Date.now()/1000);
const startAt = now + 86400;
const expireBy = now + 600;
const quote = {
  id: quoteId, subscription_id: subscriptionId, owner_user_id: owner.userId,
  target_plan_version: 'standard-test-v1', target_amount_paise: 249900, total_paise:5900, currency: 'INR',
  provider_subscription_id: 'sub_Previous', period_end: new Date(startAt*1000).toISOString(),
  subtotal_paise:5000,tax_paise:900,tax_policy_version:'sandbox-v1',tax_basis_points:1800,
  included_token_increment:66666,
  expires_at: new Date(expireBy*1000+123).toISOString()
};
const oldStart = startAt - 30*86400;
Object.assign(quote,{
  current_plan_version:'starter-test-v1',current_amount_paise:99900,
  period_start:new Date(oldStart*1000).toISOString(),source_payment_id:'pay_Previous'
});
const priorInvoice = {id:'inv_Previous',subscription_id:'sub_Previous',payment_id:'pay_Previous',
  order_id:'order_Previous',status:'paid',amount:99900,amount_paid:99900,amount_due:0,currency:'INR',
  billing_start:oldStart,billing_end:startAt};
const priorCapture = {id:'pay_Previous',order_id:'order_Previous',status:'captured',amount:99900,currency:'INR',amount_refunded:0};
const prior = {id:'sub_Previous',plan_id:'plan_Starter',start_at:oldStart,current_start:oldStart,
  current_end:startAt,charge_at:startAt,status:'active',paid_count:1,quantity:1};
const initial = { quote_id: quoteId, subscription_id: subscriptionId, target_provider_plan_id: 'plan_Standard' };
const paymentTerms = {consent:'paid-upgrade-payment-v1',totalPaise:quote.total_paise,currency:'INR'};
const linkRef = 'tu_'+quoteId.replaceAll('-','');
const linkId = 'plink_Proration';
const validRemote = {
  id: 'sub_New', plan_id: 'plan_Standard', start_at: startAt, expire_by: expireBy, created_at: now,
  quantity: 1, paid_count: 0, status: 'created', current_start:null, current_end:null, charge_at:null,
  notes: { teviq_upgrade_quote_id: quoteId, teviq_subscription_id: subscriptionId }
};

function fixture() {
  const state = { intent: { ...initial }, remote: {...validRemote}, list: [], invoices: [], predecessor: {...prior}, predecessorInvoices:[priorInvoice], requests: [], dbWrites: [], localStatus:{}, receipts:new Map(), subscriptionReceipts:new Map() };
  const db = {
    from(table) {
      const filters = {};
      let unboundCheckout = false;
      return {
        select() { return this; },
        order() { return this; },
        not(key, operator, value) {
          assert.deepEqual([table,key,operator,value], ['billing_paid_upgrade_intents','proration_claimed_at','is',null]);
          unboundCheckout = true;
          return this;
        },
        is(key, value) {
          assert.deepEqual([table,key,value], ['billing_paid_upgrade_intents','proration_payment_id',null]);
          return this;
        },
        limit(count) {
          if (unboundCheckout) {
            assert.equal(count,1);
            return { data: state.intent?.proration_claimed_at && !state.intent.proration_payment_id ? [{quote_id:quoteId}] : [] };
          }
          return this;
        },
        eq(col,value) { filters[col]=value; return this; },
        async upsert(receipt) {
          assert.equal(table,'billing_subscription_webhook_receipts');
          state.subscriptionReceipts.set(receipt.body_sha256,receipt);
          return {error:null};
        },
        async single() { return this.read(false); },
        async maybeSingle() { return this.read(true); },
        read(optional) {
          const row = {
            billing_subscriptions: { id:subscriptionId, brand_id:owner.brandId, owner_user_id:owner.userId,
              provider_subscription_id:'sub_Previous',provider_start_at:quote.period_start,provider_plan_id:'plan_Starter',
              trial_ends_at:quote.period_start,plan_version:'starter-test-v1',amount_paise:99900,currency:'INR',paid_until:quote.period_end,
              ...state.localStatus },
            billing_subscription_payments:{invoice_id:priorInvoice.id,subscription_id:subscriptionId,payment_id:'pay_Previous'},
            billing_paid_upgrade_quotes: quote,
            billing_paid_upgrade_intents: state.intent,
            billing_paid_upgrade_webhook_receipts: state.receipts.get(filters.body_sha256),
            ai_usage_cycles: {brand_id:owner.brandId,subscription_id:subscriptionId,cycle_kind:'paid',
              source_payment_id:quote.source_payment_id,period_start:quote.period_start,period_end:quote.period_end,
              included_allowance:'1000000',included_used:'120000',included_reserved:'10000'}
          }[table];
          return row && Object.entries(filters).every(([key,value])=>row[key]===value)
            ? {data:{...row}} : optional ? {data:null} : {error:new Error('fixture_not_found')};
        }
      };
    },
    async rpc(name,args) {
      state.dbWrites.push({name,args});
      if (name==='list_paid_upgrade_mandates') {
        return {data: args.p_provider===state.intent?.provider_subscription_id ? [{
          subscription_id:subscriptionId,quote_id:quoteId,provider_id:args.p_provider,kind:'paid_upgrade_pending_candidate'
        }] : []};
      }
      if (name==='record_paid_upgrade_quote') {
        assert.match(args.p_id,/^[a-f0-9-]{36}$/);
        assert.equal(args.p_target_amount,quote.target_amount_paise);
        assert.equal(args.p_tax_basis_points,quote.tax_basis_points);
        return {data:quote};
      }
      assert.equal(args.p_quote, quoteId);
      if (name==='record_verified_paid_upgrade_refund' || name==='record_verified_paid_upgrade_dispute' ||
          name==='record_paid_upgrade_refund_observation') {
        assert.equal(args.p_link,linkId);
        assert.equal(args.p_order,'order_Proration');
        assert.equal(args.p_payment,'pay_Proration');
        assert.equal(args.p_total,quote.total_paise);
        if (!state.intent.proration_payment_id) {
          assert.ok(args.p_payment_created && args.p_link_updated);
          state.intent.proration_payment_id=args.p_payment;
          state.intent.proration_order_id=args.p_order;
          state.intent.proration_outcome='captured';
          state.intent.proration_outcome_at=args.p_link_updated;
        }
        const kind=name.endsWith('dispute')?'dispute':'refund';
        state.intent.proration_financial_review_at ||= new Date().toISOString();
        state.intent.proration_financial_review_reason ||= kind;
        return {data:name.endsWith('observation')?{...state.intent}:'recorded'};
      }
      if (name==='record_paid_upgrade_webhook_receipt') {
        assert.equal(args.p_subscription,subscriptionId);
        assert.equal(args.p_link,linkId);
        assert.match(args.p_digest,/^[0-9a-f]{64}$/);
        if (state.receiptFails) return {error:new Error('fixture_receipt_write_failed')};
        if (!state.receipts.has(args.p_digest)) {
          state.receipts.set(args.p_digest,{body_sha256:args.p_digest,eventId:args.p_event_id,result:args.p_result});
        }
        if (args.p_result==='partial_review') state.intent.proration_partial_review_at ||= new Date().toISOString();
        return {data:null};
      }
      assert.equal(args.p_brand, owner.brandId);
      assert.equal(args.p_owner, owner.userId);
      if (name==='confirm_paid_upgrade_quote') {
        assert.equal(args.p_total_paise,quote.total_paise);
        assert.equal(args.p_consent_version,'paid-upgrade-v1');
        assert.equal(args.p_tax_policy_version,quote.tax_policy_version);
        state.intent ||= {...initial};
        return {data:state.intent};
      }
      if (name==='request_paid_upgrade_abort') {
        if (state.intent.proration_outcome==='captured') return {error:new Error('paid_upgrade_proration_already_captured')};
        state.intent.abort_requested_at ||= new Date().toISOString();
        if (!state.intent.provider_create_claimed_at) state.intent.closed_unstarted_at ||= state.intent.abort_requested_at;
        return {data:{...state.intent}};
      }
      if (name==='record_paid_upgrade_candidate_closed') {
        if (state.intent.proration_claimed_at) assert.ok(['cancelled','expired'].includes(state.intent.proration_outcome));
        assert.equal(args.p_candidate,validRemote.id);
        assert.ok(['cancelled','expired'].includes(args.p_status));
        assert.equal(args.p_paid_count,0);
        state.intent.abort_candidate_closed_at = new Date().toISOString();
        return {data:{...state.intent}};
      }
      if (name==='claim_paid_upgrade_predecessor_resume') {
        assert.ok(state.intent.abort_candidate_closed_at);
        assert.ok(state.intent.predecessor_pause_verified_at);
        assert.ok(!state.localStatus.cancel_requested_at);
        if (state.intent.abort_resume_attempt && !state.retryDue) return {data:null};
        state.intent.abort_resume_attempt = (state.intent.abort_resume_attempt || 0)+1;
        if (state.cancelOnResumeClaim) state.localStatus.cancel_requested_at = new Date().toISOString();
        return {data:state.intent.abort_resume_attempt};
      }
      if (name==='defer_paid_upgrade_predecessor_resume') {
        assert.equal(args.p_attempt,state.intent.abort_resume_attempt);
        assert.equal(args.p_retry_seconds,90);
        return {data:null};
      }
      if (name==='finish_paid_upgrade_abort') {
        assert.equal(args.p_predecessor,prior.id);
        assert.equal(args.p_charge_at,args.p_status==='active'?quote.period_end:null);
        state.intent.closed_aborted_at = new Date().toISOString();
        state.intent.abort_predecessor_outcome = args.p_status;
        return {data:{...state.intent}};
      }
      if (name==='claim_paid_upgrade_mandate_creation') {
        if (state.intent.provider_create_claimed_at) return {data:'already_claimed'};
        state.intent.provider_create_claimed_at = new Date().toISOString();
        return {data:'claimed'};
      }
      if (name==='claim_paid_upgrade_predecessor_pause') {
        if (state.intent.predecessor_pause_claimed_at) return {data:'already_claimed'};
        state.intent.predecessor_pause_claimed_at = new Date().toISOString();
        return {data:'claimed'};
      }
      if (name==='record_paid_upgrade_predecessor_pause') {
        assert.ok(state.intent.predecessor_pause_claimed_at);
        assert.equal(args.p_provider,'sub_Previous');
        assert.equal(args.p_status,'paused');
        assert.equal(args.p_next_charge,null);
        state.intent.predecessor_pause_verified_at ||= new Date().toISOString();
        return {data:{...state.intent}};
      }
      if (name==='record_paid_upgrade_mandate_authorization') {
        assert.equal(args.p_provider_subscription,validRemote.id);
        assert.equal(args.p_provider_charge_at,quote.period_end);
        assert.equal(args.p_paid_count,0);
        state.intent.mandate_authorization_verified_at ||= new Date().toISOString();
        return {data:{...state.intent}};
      }
      if (name==='claim_paid_upgrade_proration') {
        if (args.p_consent!==paymentTerms.consent || args.p_total!==paymentTerms.totalPaise || args.p_currency!==paymentTerms.currency) {
          return {error:new Error('paid_upgrade_proration_consent_mismatch')};
        }
        assert.ok(state.intent.mandate_authorization_verified_at);
        if (state.intent.abort_requested_at) return {error:new Error('paid_upgrade_payment_ineligible')};
        const claim=!state.intent.proration_claimed_at;
        state.intent.proration_claimed_at ||= new Date().toISOString();
        state.intent.proration_expires_at ||= new Date((now+960)*1000).toISOString();
        return {data:{claimed:claim,intent:{...state.intent}}};
      }
      if (name==='bind_paid_upgrade_proration') {
        assert.equal(args.p_link,linkId);
        assert.equal(args.p_reference,linkRef);
        state.intent.proration_link_id=args.p_link;
        state.intent.proration_provider_created_at=args.p_created;
        return {data:{...state.intent}};
      }
      if (name==='record_paid_upgrade_proration_closed' || name==='record_paid_upgrade_proration_capture') {
        assert.equal(args.p_link,linkId);
        if (name.endsWith('_closed')) assert.equal(args.p_paid,0);
        else {
          assert.equal(args.p_amount,quote.total_paise);
          assert.equal(args.p_payment,'pay_Proration');
          state.intent.proration_payment_id=args.p_payment;
          state.intent.proration_order_id=args.p_order;
          state.intent.proration_outcome_at ||= args.p_payment_updated;
        }
        state.intent.proration_outcome=args.p_status || 'captured';
        return {data:{...state.intent}};
      }
      if (name==='claim_paid_upgrade_retirement') {
        assert.equal(state.intent.proration_outcome,'captured');
        if (state.intent.retirement_started_at) return {data:null};
        state.intent.retirement_started_at=new Date().toISOString();
        return {data:1};
      }
      if (name==='record_paid_upgrade_partial_observation') {
        assert.equal(args.p_link,linkId);
        assert.ok(args.p_paid>0 && args.p_paid<quote.total_paise);
        state.intent.proration_partial_review_at ||= new Date().toISOString();
        return {data:{...state.intent}};
      }
      if (name==='hold_unapplicable_paid_upgrade') {
        const reason=state.intent.proration_partial_review_at ? 'partial_payment' : state.intent.proration_financial_review_at
          ? 'financial_review' : state.localStatus.cancel_requested_at
          ? 'customer_cancelled' : state.intent.abort_requested_at ? 'paid_abort' : null;
        if (reason) {
          state.intent.paid_handoff_hold_reason ||= reason;
          state.intent.paid_handoff_hold_at ||= new Date().toISOString();
        }
        return {data:{...state.intent}};
      }
      if (name==='record_held_upgrade_candidate_closed') {
        assert.ok(state.intent.paid_handoff_hold_at);
        assert.equal(args.p_candidate,validRemote.id);
        assert.equal(args.p_paid_count,0);
        assert.equal(args.p_status,'cancelled');
        state.intent.paid_handoff_candidate_closed_at ||= new Date().toISOString();
        return {data:{...state.intent}};
      }
      if (name==='apply_verified_paid_upgrade') {
        assert.ok(state.intent.retirement_started_at);
        assert.equal(state.predecessor.status,'cancelled');
        assert.equal(args.p_predecessor,prior.id);
        assert.equal(args.p_predecessor_ended,new Date(state.predecessor.ended_at*1000).toISOString());
        assert.equal(args.p_candidate,validRemote.id);
        assert.equal(args.p_charge_at,quote.period_end);
        assert.equal(args.p_payment,'pay_Proration');
        assert.deepEqual(args.p_features,['widget','whatsapp']);
        state.intent.applied_at=new Date().toISOString();
        return {data:{...state.intent}};
      }
      assert.equal(name,'bind_paid_upgrade_mandate');
      assert.equal(args.p_provider_subscription,validRemote.id);
      assert.equal(args.p_paid_count,0);
      state.intent.provider_subscription_id = args.p_provider_subscription;
      state.intent.provider_created_at = args.p_provider_created;
      state.intent.provider_bound_at = new Date().toISOString();
      return {data:{...state.intent}};
    }
  };
  const gateway = createSubscriptionGateway({
    keyId:'rzp_test_fixture', keySecret:'stub',
    fetchImpl:async (raw,options) => {
      const url = new URL(raw);
      assert.equal(url.hostname,'api.razorpay.com');
      state.requests.push({ path:url.pathname, method:options.method, body:options.body&&JSON.parse(options.body) });
      if (url.pathname==='/v1/plans/plan_Standard') {
        return {ok:true,json:async()=>({period:'monthly',interval:1,item:{amount:249900,currency:'INR'}})};
      }
      if (url.pathname==='/v1/payment_links' && options.method==='POST') {
        const body=JSON.parse(options.body);
        assert.equal(body.reference_id,linkRef);
        assert.equal(body.expire_by,now+960);
        assert.equal(body.amount,quote.total_paise);
        assert.equal(body.accept_partial,false);
        assert.deepEqual(body.notify,{sms:false,email:false});
        state.paymentLink={...body,id:linkId,status:'created',amount_paid:0,short_url:'https://rzp.io/rzp/TestCheckout',
          created_at:Math.floor(Date.parse(state.intent.proration_claimed_at)/1000),payments:null};
        if (state.linkTimeout) throw new Error('fixture_link_timeout');
        return {ok:true,json:async()=>({id:linkId})};
      }
      if (url.pathname==='/v1/payment_links' && options.method==='GET') {
        assert.equal(url.searchParams.get('reference_id'),linkRef);
        return {ok:true,json:async()=>({payment_links:state.linkList || [state.paymentLink]})};
      }
      if (url.pathname===`/v1/payment_links/${linkId}`) {
        return {ok:true,json:async()=>state.paymentLink};
      }
      if (url.pathname===`/v1/payment_links/${linkId}/cancel` && options.method==='POST') {
        state.paymentLink={...state.paymentLink,status:'cancelled',cancelled_at:state.paymentLink.created_at};
        if (state.linkCancelTimeout) throw new Error('fixture_link_cancel_timeout');
        return {ok:true,json:async()=>state.paymentLink};
      }
      if (url.pathname==='/v1/payments/pay_Proration') {
        return {ok:true,json:async()=>state.prorationPayment};
      }
      if (url.pathname==='/v1/orders/order_Proration') {
        return {ok:true,json:async()=>({id:'order_Proration',receipt:linkRef,amount:quote.total_paise,currency:'INR',
          amount_paid:quote.total_paise,amount_due:0,status:'paid'})};
      }
      if (url.pathname==='/v1/payments/pay_Proration/refunds/rfnd_Proration') {
        return {ok:true,json:async()=>state.prorationRefund};
      }
      if (url.pathname==='/v1/disputes/disp_Proration') {
        return {ok:true,json:async()=>state.prorationDispute};
      }
      if (url.pathname==='/v1/subscriptions'&&options.method==='POST') {
        if (state.timeout) throw new Error('fixture_timeout');
        return {ok:true,json:async()=>({id:validRemote.id})};
      }
      if (url.pathname==='/v1/subscriptions'&&options.method==='GET') {
        return {ok:true,json:async()=>({items:state.list})};
      }
      if (url.pathname==='/v1/subscriptions/sub_Previous/pause' && options.method==='POST') {
        assert.deepEqual(JSON.parse(options.body),{pause_at:'now'});
        state.predecessor={...prior,status:'paused',charge_at:null};
        if(state.pauseTimeout) throw new Error('fixture_pause_timeout');
        return {ok:true,json:async()=>state.predecessor};
      }
      if (url.pathname==='/v1/subscriptions/sub_Previous/cancel' && options.method==='POST') {
        assert.deepEqual(JSON.parse(options.body),{cancel_at_cycle_end:false});
        assert.ok(state.intent.retirement_started_at);
        state.predecessor={...prior,status:'cancelled',charge_at:null,ended_at:Math.floor(Date.now()/1000)};
        if (state.retirementTimeout) throw new Error('fixture_retirement_timeout');
        return {ok:true,json:async()=>state.predecessor};
      }
      if (url.pathname==='/v1/subscriptions/sub_Previous/resume' && options.method==='POST') {
        assert.deepEqual(JSON.parse(options.body),{resume_at:'now'});
        assert.ok(state.intent.abort_candidate_closed_at);
        if (state.rateLimited) return {ok:false,status:429,headers:new Headers({'retry-after':'90'})};
        if (!state.resumeDoesNotApply) state.predecessor={...prior};
        if (state.resumeTimeout) throw new Error('fixture_resume_timeout');
        return {ok:true,json:async()=>state.predecessor};
      }
      if (url.pathname==='/v1/subscriptions/sub_New/cancel' && options.method==='POST') {
        assert.deepEqual(JSON.parse(options.body),{cancel_at_cycle_end:false});
        state.remote={...state.remote,status:'cancelled',charge_at:null};
        if (state.cancelTimeout) throw new Error('fixture_cancel_timeout');
        return {ok:true,json:async()=>state.remote};
      }
      if (url.pathname==='/v1/subscriptions/sub_Previous') {
        return {ok:true,json:async()=>state.predecessor};
      }
      if (url.pathname==='/v1/payments/pay_Previous') {
        return {ok:true,json:async()=>priorCapture};
      }
      if (url.pathname==='/v1/invoices') {
        const target=url.searchParams.get('subscription_id');
        assert.ok([validRemote.id,prior.id].includes(target));
        return {ok:true,json:async()=>({items:target===prior.id?state.predecessorInvoices:state.invoices})};
      }
      if (url.pathname==='/v1/payments/pay_Nominal') {
        return {ok:true,json:async()=>state.payment};
      }
      if (url.pathname==='/v1/subscriptions/sub_New') {
        return {ok:true,json:async()=>state.remote};
      }
      throw new Error('unexpected_provider_work');
    }
  });
  return { state, deps:{db,gateway}, run(account=owner){ return prepare(account,{db,gateway}); } };
}

(async()=>{
  process.env.NODE_ENV='production';
  process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='true';
  process.env.BILLING_TEST_ENABLED='true';
  process.env.AI_TRIAL_METERING_ENABLED='true';
  process.env.RAZORPAY_TEST_PLAN_IDS=JSON.stringify({'standard-test-v1':'plan_Standard'});
  const fresh = fixture();
  await assert.rejects(fresh.run(), /paid_upgrade_unavailable/);
  Object.assign(process.env,{NODE_ENV:'staging',SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY:'fixture',RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'});
  await assert.rejects(fresh.run({...owner,userId:'other-owner'}), /fixture_not_found/);
  assert.deepEqual(fresh.state.requests, []);
  const live = fixture();
  live.deps.gateway.keyId = 'rzp_live_fixture';
  await assert.rejects(live.run(),/test_credentials_required/);
  assert.deepEqual(live.state.requests, []);

  assert.equal((await fresh.run()).provider_subscription_id,validRemote.id);
  assert.deepEqual(fresh.state.requests.map(r=>[r.method,r.path]),[
    ['GET','/v1/plans/plan_Standard'],['POST','/v1/subscriptions'],['GET','/v1/subscriptions/sub_New']
  ]);
  assert.deepEqual(fresh.state.requests[1].body,{
    plan_id:'plan_Standard',quantity:1,total_count:12,customer_notify:false,start_at:startAt,expire_by:expireBy,
    notes:{teviq_upgrade_quote_id:quoteId,teviq_subscription_id:subscriptionId}
  });
  await fresh.run();
  assert.equal(fresh.state.requests.length,3,'bound state is replayable without another provider POST');

  const timedOut = fixture();
  timedOut.state.timeout=true;
  await assert.rejects(timedOut.run(),/fixture_timeout/);
  await assert.rejects(timedOut.run(),/paid_upgrade_mandate_recovery_pending/);
  timedOut.state.list=[validRemote, validRemote];
  await assert.rejects(timedOut.run(),/upgrade_mandate_lookup_incomplete/);
  timedOut.state.list=[validRemote,{...validRemote,id:'sub_Duplicate'}];
  await assert.rejects(timedOut.run(),/duplicate_upgrade_mandates_require_review/);
  timedOut.state.list=[validRemote];
  assert.equal((await timedOut.run()).provider_subscription_id,validRemote.id);
  assert.equal(timedOut.state.requests.filter(r=>r.method==='POST').length,1);

  for (const patch of [
    {start_at:startAt+1}, {expire_by:expireBy+1}, {plan_id:'plan_Wrong'}, {paid_count:1},
    {quantity:2}, {status:'authenticated'}, {id:'sub_Foreign'},
    {notes:{...validRemote.notes,teviq_subscription_id:'foreign'}}
  ]) {
    const mismatch = fixture();
    mismatch.state.remote={...validRemote,...patch};
    await assert.rejects(mismatch.run(),/paid_upgrade_mandate_evidence_mismatch/);
    assert.equal(mismatch.state.dbWrites.some(w=>w.name==='bind_paid_upgrade_mandate'),false);
  }
  const verify = () => verifyAuthorization(owner,fresh.deps);
  await assert.rejects(verifyAuthorization({...owner,userId:'other-owner'},fresh.deps), /fixture_not_found/);
  assert.deepEqual(await verify(),{status:'created',authorization:null});
  const authenticated = {...validRemote,status:'authenticated',current_start:null,current_end:null,charge_at:startAt};
  fresh.state.remote={...authenticated,paid_count:1};
  await assert.rejects(verify(),/paid_upgrade_mandate_evidence_mismatch/);
  fresh.state.remote={...authenticated,charge_at:startAt+1};
  await assert.rejects(verify(),/paid_upgrade_authorization_evidence_mismatch/);
  fresh.state.remote={...authenticated,current_start:startAt-1};
  await assert.rejects(verify(),/paid_upgrade_authorization_evidence_mismatch/);
  fresh.state.remote=authenticated;
  await assert.rejects(verify(),/paid_upgrade_predecessor_hold_required/);
  const hold=()=>preparePredecessorHold(owner,fresh.deps);
  fresh.state.predecessorInvoices=[{...priorInvoice,amount_paid:1}];
  await assert.rejects(hold(),/paid_upgrade_predecessor_evidence_mismatch/);
  assert.equal(fresh.state.requests.some(r=>r.path.endsWith('/pause')),false);
  fresh.state.predecessorInvoices=[priorInvoice];
  fresh.state.predecessor={...prior,status:'paused',charge_at:null};
  await assert.rejects(hold(),/paid_upgrade_predecessor_pause_unowned/);
  fresh.state.predecessor=prior;
  fresh.state.pauseTimeout=true;
  await assert.rejects(hold(),/fixture_pause_timeout/);
  const pauseEvidence=await hold();
  assert.ok(pauseEvidence.predecessor_pause_verified_at);
  assert.equal(fresh.state.requests.filter(r=>r.path.endsWith('/pause')).length,1);
  fresh.state.predecessor=prior;
  await assert.rejects(verify(),/paid_upgrade_predecessor_hold_required/);
  fresh.state.predecessor={...prior,status:'paused',charge_at:null};
  fresh.state.invoices=[{id:'inv_Nominal',subscription_id:validRemote.id,status:'issued',
    amount:249900,currency:'INR',amount_paid:0,billing_start:startAt}];
  await assert.rejects(verify(),/paid_upgrade_unexpected_mandate_invoice/);
  fresh.state.invoices=[{id:'inv_Nominal',subscription_id:validRemote.id,status:'paid',
    amount:500,currency:'INR',amount_paid:500,amount_due:0,payment_id:'pay_Nominal',order_id:'order_Nominal'}];
  fresh.state.payment={id:'pay_Nominal',order_id:'order_Wrong',amount:500,currency:'INR',amount_refunded:500,status:'refunded'};
  await assert.rejects(verify(),/paid_upgrade_unexpected_authorization_payment/);
  assert.equal(fresh.state.dbWrites.some(w=>w.name==='record_paid_upgrade_mandate_authorization'),false);
  // Provider Test Mode read-back for an authenticated probe returned no invoices.
  fresh.state.invoices=[];
  const signedBinding = { subscriptionId, quoteId, providerId: validRemote.id };
  const requestCount = fresh.state.requests.length;
  const writeCount = fresh.state.dbWrites.length;
  await assert.rejects(verifyProviderAuthorization({
    ...signedBinding, subscriptionId: randomUUID()
  }, fresh.deps), /fixture_not_found/);
  await assert.rejects(verifyProviderAuthorization({
    ...signedBinding, providerId: 'sub_Foreign'
  }, fresh.deps), /paid_upgrade_mandate_evidence_mismatch/);
  assert.equal(fresh.state.requests.length, requestCount);
  assert.equal(fresh.state.dbWrites.length, writeCount);
  const verified = await verifyProviderAuthorization(signedBinding, fresh.deps);
  assert.ok(verified.authorization.mandate_authorization_verified_at);
  assert.equal(verified.status,'authenticated');
  fresh.state.invoices=[{id:'inv_Nominal',subscription_id:validRemote.id,status:'paid',
    amount:500,currency:'INR',amount_paid:500,amount_due:0,payment_id:'pay_Nominal',order_id:'order_Nominal'}];
  fresh.state.payment.order_id='order_Nominal';
  assert.deepEqual(await verify(),verified);
  fresh.state.invoices.push({...fresh.state.invoices[0],id:'inv_DuplicateNominal'});
  await assert.rejects(verify(),/paid_upgrade_unexpected_mandate_invoice/);
  assert.equal(fresh.state.requests.filter(r=>r.method==='POST'&&r.path==='/v1/subscriptions').length,1);

  const unstarted = fixture();
  assert.ok((await abort(owner,unstarted.deps)).closed_unstarted_at);
  assert.deepEqual(unstarted.state.requests,[]);
  await assert.rejects(unstarted.run(),/paid_upgrade_intent_closed/);

  const closed = fixture();
  await closed.run();
  closed.state.cancelTimeout=true;
  await assert.rejects(abort(owner,closed.deps),/fixture_cancel_timeout/);
  assert.equal(closed.state.intent.abort_candidate_closed_at,undefined);
  assert.equal((await abort(owner,closed.deps)).abort_predecessor_outcome,'active');
  assert.equal(closed.state.requests.filter(r=>r.path.endsWith('/cancel')).length,1);
  assert.equal(closed.state.requests.some(r=>r.path.endsWith('/resume')),false);
  await assert.rejects(verifyAuthorization(owner,closed.deps),/paid_upgrade_intent_closed/);

  const unknownCreate = fixture();
  unknownCreate.state.timeout=true;
  await assert.rejects(unknownCreate.run(),/fixture_timeout/);
  await assert.rejects(abort(owner,unknownCreate.deps),/paid_upgrade_mandate_recovery_pending/);
  assert.equal(unknownCreate.state.intent.closed_aborted_at,undefined);
  unknownCreate.state.list=[validRemote];
  assert.ok((await abort(owner,unknownCreate.deps)).closed_aborted_at);
  assert.equal(unknownCreate.state.requests.filter(r=>r.method==='POST' && r.path==='/v1/subscriptions').length,1);

  const unresolved = fixture();
  await unresolved.run();
  unresolved.state.invoices=[{id:'inv_Wrong',subscription_id:validRemote.id,status:'issued',
    amount:249900,currency:'INR',amount_paid:0,billing_start:startAt}];
  await assert.rejects(abort(owner,unresolved.deps),/paid_upgrade_unexpected_mandate_invoice/);
  assert.equal(unresolved.state.requests.some(r=>r.path.endsWith('/cancel')),false);

  const ambiguousPause = fixture();
  await ambiguousPause.run();
  ambiguousPause.state.intent.predecessor_pause_claimed_at=new Date().toISOString();
  await assert.rejects(abort(owner,ambiguousPause.deps),/paid_upgrade_predecessor_resume_pending/);
  assert.equal(ambiguousPause.state.intent.closed_aborted_at,undefined);

  async function pausedUpgrade() {
    const upgrade=fixture();
    await upgrade.run();
    await preparePredecessorHold(owner,upgrade.deps);
    upgrade.state.remote={...authenticated};
    await verifyAuthorization(owner,upgrade.deps);
    return upgrade;
  }

  const lostAuthorizationCallback=fixture();
  await lostAuthorizationCallback.run();
  await preparePredecessorHold(owner,lostAuthorizationCallback.deps);
  const beforeUnboundRecovery = lostAuthorizationCallback.state.requests.length;
  await assert.rejects(recoverClaimedUpgrade({ quoteId: randomUUID() }, lostAuthorizationCallback.deps),
    /fixture_not_found/);
  assert.equal(lostAuthorizationCallback.state.requests.length, beforeUnboundRecovery);
  assert.equal(await recoverClaimedUpgrade({ quoteId }, lostAuthorizationCallback.deps), 'waiting');
  assert.equal(lostAuthorizationCallback.state.intent.mandate_authorization_verified_at,undefined);
  lostAuthorizationCallback.state.remote={...authenticated};
  assert.equal(await recoverClaimedUpgrade({ quoteId },lostAuthorizationCallback.deps),'waiting');
  assert.ok(lostAuthorizationCallback.state.intent.mandate_authorization_verified_at);
  assert.equal(lostAuthorizationCallback.state.paymentLink,undefined,'a recovered mandate cannot create a payment');
  assert.equal(lostAuthorizationCallback.state.intent.applied_at,undefined);

  const authRace = fixture();
  await authRace.run();
  await preparePredecessorHold(owner, authRace.deps);
  const getMandate = authRace.deps.gateway.get;
  authRace.deps.gateway.get = async id => {
    const result = await getMandate(id);
    authRace.state.localStatus.renewal_charge_review_required = true;
    return result;
  };
  assert.equal(await authorizationSession(owner, authRace.deps), null,
    'A review opened during provider read must withhold the authorization session');

  const linkRace = await pausedUpgrade();
  await prepareProration(owner, paymentTerms, linkRace.deps);
  const getLink = linkRace.deps.gateway.paymentLink;
  linkRace.deps.gateway.paymentLink = async id => {
    const result = await getLink(id);
    linkRace.state.intent.recovery_review_at = new Date().toISOString();
    return result;
  };
  assert.equal(await prorationCheckoutUrl(owner, linkRace.deps), null,
    'A recovery review opened during link verification must withhold the hosted payment URL');

  const resumeTimeout=await pausedUpgrade();
  resumeTimeout.state.resumeTimeout=true;
  await assert.rejects(abort(owner,resumeTimeout.deps),/fixture_resume_timeout/);
  assert.equal((await abort(owner,resumeTimeout.deps)).abort_predecessor_outcome,'active');
  assert.equal(resumeTimeout.state.requests.filter(r=>r.path.endsWith('/resume')).length,1);

  const wrongAnchor=await pausedUpgrade();
  wrongAnchor.state.resumeDoesNotApply=true;
  await assert.rejects(abort(owner,wrongAnchor.deps),/paid_upgrade_predecessor_resume_pending/);
  wrongAnchor.state.predecessor={...prior,charge_at:startAt+1};
  await assert.rejects(abort(owner,wrongAnchor.deps),/paid_upgrade_predecessor_evidence_mismatch/);
  assert.equal(wrongAnchor.state.requests.filter(r=>r.path.endsWith('/resume')).length,1);

  const rateLimited=await pausedUpgrade();
  rateLimited.state.rateLimited=true;
  await assert.rejects(abort(owner,rateLimited.deps),error=>error.httpStatus===429);
  await assert.rejects(abort(owner,rateLimited.deps),/paid_upgrade_predecessor_resume_pending/);
  assert.equal(rateLimited.state.requests.filter(r=>r.path.endsWith('/resume')).length,1);
  rateLimited.state.retryDue=true;
  rateLimited.state.rateLimited=false;
  assert.equal((await abort(owner,rateLimited.deps)).abort_predecessor_outcome,'active');
  assert.equal(rateLimited.state.requests.filter(r=>r.path.endsWith('/resume')).length,2);
  assert.equal(rateLimited.state.requests.filter(r=>r.path.endsWith('/cancel')).length,1);

  const customerCancelled=await pausedUpgrade();
  customerCancelled.state.cancelOnResumeClaim=true;
  await assert.rejects(abort(owner,customerCancelled.deps),/paid_upgrade_predecessor_cancellation_pending/);
  assert.equal(customerCancelled.state.requests.some(r=>r.path.endsWith('/resume')),false);

  const unknownLink=await pausedUpgrade();
  unknownLink.state.linkTimeout=true;
  await assert.rejects(prepareProration(owner,{...paymentTerms,totalPaise:1},unknownLink.deps),/paid_upgrade_proration_consent_mismatch/);
  await assert.rejects(prepareProration(owner,paymentTerms,unknownLink.deps),/fixture_link_timeout/);
  unknownLink.state.linkList=[];
  await assert.rejects(abort(owner,unknownLink.deps),/paid_upgrade_payment_link_recovery_pending/);
  assert.equal(unknownLink.state.requests.some(r=>r.path.endsWith('/cancel')),false);
  unknownLink.state.linkList=[unknownLink.state.paymentLink,unknownLink.state.paymentLink];
  await assert.rejects(abort(owner,unknownLink.deps),/duplicate_upgrade_payment_links_require_review/);
  unknownLink.state.linkList=[unknownLink.state.paymentLink];
  unknownLink.state.linkCancelTimeout=true;
  await assert.rejects(abort(owner,unknownLink.deps),/fixture_link_cancel_timeout/);
  assert.equal(unknownLink.state.requests.some(r=>r.path.endsWith('/sub_New/cancel')),false);
  assert.equal((await abort(owner,unknownLink.deps)).abort_predecessor_outcome,'active');
  assert.equal(unknownLink.state.requests.filter(r=>r.path==='/v1/payment_links'&&r.method==='POST').length,1);
  assert.equal(unknownLink.state.requests.filter(r=>r.path.endsWith('/plink_Proration/cancel')).length,1);

  const capturedLink=await pausedUpgrade();
  const boundLink=await prepareProration(owner,paymentTerms,capturedLink.deps);
  assert.equal(boundLink.proration_link_id,linkId);
  assert.deepEqual(await prepareProration(owner,paymentTerms,capturedLink.deps),boundLink);
  const checkoutTime=capturedLink.state.paymentLink.created_at;
  const paymentAllocation={payment_id:'pay_Proration',created_at:checkoutTime,
    amount:quote.total_paise,status:'captured'};
  Object.assign(capturedLink.state.paymentLink,{status:'paid',amount_paid:quote.total_paise,
    order_id:'order_Proration',updated_at:checkoutTime,payments:[paymentAllocation]});
  capturedLink.state.prorationPayment={id:'pay_Proration',order_id:'order_Proration',amount:quote.total_paise,
    currency:'INR',captured:true,status:'captured',amount_refunded:1,created_at:checkoutTime};
  await assert.rejects(verifyProrationCapture(owner,capturedLink.deps),/paid_upgrade_application_requires_review/);
  assert.equal(capturedLink.state.intent.proration_financial_review_reason,'refund');
  assert.equal(capturedLink.state.dbWrites.some(w=>w.name==='record_verified_paid_upgrade_refund'),false);
  await assert.rejects(abort(owner,capturedLink.deps),/paid_upgrade_proration_already_captured/);
  capturedLink.state.prorationPayment.amount_refunded=0;
  await assert.rejects(verifyProrationCapture(owner,capturedLink.deps),/paid_upgrade_application_requires_review/);
  await assert.rejects(abort(owner,capturedLink.deps),/paid_upgrade_proration_already_captured/);
  assert.equal(capturedLink.state.requests.some(r=>r.path.endsWith('/cancel')||r.path.endsWith('/resume')),false);
  await assert.rejects(applyVerifiedUpgrade(owner,capturedLink.deps),/paid_upgrade_usage_cycle_unavailable/);
  process.env.AI_WALLET_FOUNDATION_ENABLED='true';
  await assert.rejects(applyVerifiedUpgrade(owner,capturedLink.deps),/paid_upgrade_application_requires_review/);
  const payableUpgrade=await pausedUpgrade();
  await prepareProration(owner,paymentTerms,payableUpgrade.deps);
  const paidAt=payableUpgrade.state.paymentLink.created_at;
  Object.assign(payableUpgrade.state.paymentLink,{status:'paid',amount_paid:quote.total_paise,order_id:'order_Proration',
    updated_at:paidAt,payments:[{...paymentAllocation,created_at:paidAt}]});
  payableUpgrade.state.prorationPayment={...capturedLink.state.prorationPayment,created_at:paidAt};
  await verifyProrationCapture(owner,payableUpgrade.deps);
  payableUpgrade.state.remote.charge_at=startAt+1;
  await assert.rejects(applyVerifiedUpgrade(owner,payableUpgrade.deps),/paid_upgrade_authorization_evidence_mismatch/);
  payableUpgrade.state.remote.charge_at=startAt;
  payableUpgrade.state.prorationPayment.amount=101;
  await assert.rejects(applyVerifiedUpgrade(owner,payableUpgrade.deps),/paid_upgrade_proration_capture_unverified/);
  assert.equal(payableUpgrade.state.requests.some(r=>r.path.endsWith('/sub_Previous/cancel')),false);
  payableUpgrade.state.prorationPayment.amount=quote.total_paise;
  payableUpgrade.state.retirementTimeout=true;
  await assert.rejects(applyVerifiedUpgrade(owner,payableUpgrade.deps),/fixture_retirement_timeout/);
  assert.equal(payableUpgrade.state.intent.applied_at,undefined);
  const activeUpgrade=await applyVerifiedUpgrade(owner,payableUpgrade.deps);
  assert.ok(activeUpgrade.applied_at);
  const appliedRequestCount=payableUpgrade.state.requests.length;
  assert.deepEqual(await applyVerifiedUpgrade(owner,payableUpgrade.deps),activeUpgrade);
  assert.equal(payableUpgrade.state.requests.length,appliedRequestCount);
  assert.equal(payableUpgrade.state.requests.filter(r=>r.path.endsWith('/sub_Previous/cancel')).length,1);
  console.log('PASS paid upgrade retirement recovery, fresh candidate/capture verification and application replay');
  async function capturedWithoutWebhook({ customerCancelled = false } = {}) {
    const upgrade=await pausedUpgrade();
    await prepareProration(owner,paymentTerms,upgrade.deps);
    const paidAt=upgrade.state.paymentLink.created_at;
    Object.assign(upgrade.state.paymentLink,{status:'paid',amount_paid:quote.total_paise,order_id:'order_Proration',
      updated_at:paidAt,payments:[{...paymentAllocation,created_at:paidAt}]});
    upgrade.state.prorationPayment={...capturedLink.state.prorationPayment,created_at:paidAt};
    if (customerCancelled) upgrade.state.localStatus.cancel_requested_at=new Date().toISOString();
    return upgrade;
  }
  const missedCapture=await capturedWithoutWebhook();
  assert.equal(missedCapture.state.intent.proration_outcome,undefined);
  assert.equal(await recoverClaimedUpgrade({ quoteId },missedCapture.deps),'done');
  assert.ok(missedCapture.state.intent.applied_at);
  const cancelledDuringPayment=await capturedWithoutWebhook({customerCancelled:true});
  assert.equal(await recoverClaimedUpgrade({ quoteId },cancelledDuringPayment.deps),'review');
  assert.equal(cancelledDuringPayment.state.intent.proration_outcome,'captured');
  assert.equal(cancelledDuringPayment.state.intent.paid_handoff_hold_reason,'customer_cancelled');
  assert.ok(cancelledDuringPayment.state.intent.paid_handoff_candidate_closed_at);
  assert.equal(cancelledDuringPayment.state.intent.applied_at,undefined);
  assert.equal(cancelledDuringPayment.state.requests.some(r=>r.path.endsWith('/sub_Previous/cancel')||r.path.endsWith('/resume')),false);
  const missedClosure=await pausedUpgrade();
  await prepareProration(owner,paymentTerms,missedClosure.deps);
  assert.equal(await recoverClaimedUpgrade({ quoteId },missedClosure.deps),'waiting');
  Object.assign(missedClosure.state.paymentLink,{status:'cancelled',cancelled_at:missedClosure.state.paymentLink.created_at});
  assert.equal(await recoverClaimedUpgrade({ quoteId },missedClosure.deps),'done');
  assert.equal(missedClosure.state.intent.abort_predecessor_outcome,'active');
  const partialWithoutWebhook=await pausedUpgrade();
  await prepareProration(owner,paymentTerms,partialWithoutWebhook.deps);
  Object.assign(partialWithoutWebhook.state.paymentLink,{status:'partially_paid',amount_paid:1});
  assert.equal(await recoverClaimedUpgrade({ quoteId },partialWithoutWebhook.deps),'review');
  assert.ok(partialWithoutWebhook.state.intent.proration_partial_review_at);
  assert.equal(partialWithoutWebhook.state.intent.paid_handoff_hold_reason,'partial_payment');
  assert.ok(partialWithoutWebhook.state.intent.paid_handoff_candidate_closed_at);
  console.log('PASS background upgrade recovery handles lost webhooks, unpaid checkout and a paid cancellation hold');
  console.log('PASS exact proration checkout, ambiguous recovery, and capture-versus-abort safety');
  customerCancelled.state.localStatus.provider_status='cancelled';
  customerCancelled.state.localStatus.cancelled_at=new Date().toISOString();
  customerCancelled.state.predecessor={...prior,status:'cancelled',charge_at:null};
  assert.equal((await abort(owner,customerCancelled.deps)).abort_predecessor_outcome,'cancelled');
  assert.equal(customerCancelled.state.requests.some(r=>r.path.endsWith('/resume')),false);

  process.env.RAZORPAY_WEBHOOK_SECRET='fixture-proration-webhook-secret';
  const app=express();
  app.use(express.json({verify:(req,_res,body)=>{req.rawBody=body;}}));
  app.use('/billing-webhook',require('../routes/billingWebhook.routes'));
  clerkMetadata.getUserPublicMetadata=async()=>({brandId:owner.brandId});
  app.use('/subscriptions',(req,_res,next)=>{
    const userId=req.get('x-fixture-user');
    if(userId)req.auth={userId,sessionType:userId==='demo'?'demo':'dashboard'};
    next();
  },require('../routes/subscriptions.routes'));
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  let current;
  billing.dependencies=()=>current.deps;
  const post=(event,{signed=true,id=linkId,reference=linkRef,eventId='original',payload}={})=>{
    // Financial fields in the signed webhook are deliberately different.
    // Only authenticated read-back can supply money and checkout evidence.
    const body=JSON.stringify({event,payload:payload||{payment_link:{entity:{
      id,reference_id:reference,amount:1,amount_paid:0
    }}}});
    const headers={'content-type':'application/json','x-razorpay-event-id':eventId};
    if (signed) headers['x-razorpay-signature']=createHmac('sha256',process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    return fetch(`http://127.0.0.1:${server.address().port}/billing-webhook`,{method:'POST',headers,body});
  };
  try {
    Object.assign(process.env,{
      BILLING_TEST_PAID_UPGRADE_CHECKOUT_BRAND_ID:owner.brandId,
      BILLING_TEST_PAID_UPGRADE_TAX_POLICY_VERSION:quote.tax_policy_version,
      AI_FUNDED_USAGE_ENABLED:'true',
      SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY:'fixture',RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'
    });
    const customer=(path='',body,user=owner.userId)=>fetch(
      `http://127.0.0.1:${server.address().port}/subscriptions/${owner.brandId}/paid-upgrade${path}`,{
        headers:{'content-type':'application/json',...(user?{'x-fixture-user':user}:{})},
        ...(body?{method:'POST',body:JSON.stringify(body)}:{})
      });
    current=fixture();
    current.state.intent=null;
    const terms={totalPaise:quote.total_paise,currency:'INR'};
    const mandateConsent={...terms,consentVersion:'paid-upgrade-v1'};
    const payConsent={...terms,consentVersion:'paid-upgrade-payment-v1'};
    const path='/'+quoteId;
    assert.equal((await customer('',undefined,null)).status,403);
    assert.equal((await customer('',undefined,'demo')).status,403);
    assert.equal((await customer(path+'/confirm',mandateConsent,'other')).status,404);
    assert.equal((await customer('/quote',{targetPlanId:quote.target_plan_version})).status,503,'tax policy required');
    process.env.BILLING_TEST_PAID_UPGRADE_TAX_BPS=String(quote.tax_basis_points);
    const quoted=await customer('/quote',{targetPlanId:quote.target_plan_version});
    assert.equal(quoted.headers.get('cache-control'),'no-store');
    const contract=await quoted.json();
    assert.equal(contract.quote.totalPaise,5900);
    assert.equal(contract.quote.nextMonthlyPaise,249900);
    assert.equal(contract.usage.projectedAvailable,'936666');
    assert.equal((await customer(path+'/confirm',{...mandateConsent,totalPaise:1})).status,400);
    assert.deepEqual(current.state.requests,[],'quote and consent failures must not change the provider');
    const authorizedCheckout=await (await customer(path+'/confirm',mandateConsent)).json();
    assert.equal(authorizedCheckout.upgrade.stage,'authorize');
    assert.equal(authorizedCheckout.authorization.providerSubscriptionId,'sub_New');
    assert.equal((await customer(path+'/payment',payConsent)).status,200);
    assert.equal(current.state.paymentLink,undefined,'authorization must be verified before requesting payment');
    current.state.remote={...validRemote,status:'authenticated',charge_at:startAt};
    assert.equal((await (await customer(path+'/refresh',{})).json()).upgrade.stage,'payment');
    assert.equal((await customer(path+'/payment',mandateConsent)).status,400);
    for (const flag of ['review_required','renewal_charge_review_required','subscription_refund_review_required']) {
      current.state.localStatus[flag]=true;
      assert.equal((await (await customer()).json()).upgrade.stage,'review');
      const held=await (await customer(path+'/payment',payConsent)).json();
      assert.equal(held.checkoutUrl,null);
      assert.equal(current.state.paymentLink,undefined);
      current.state.localStatus[flag]=false;
    }
    const payment=await (await customer(path+'/payment',payConsent)).json();
    assert.equal(payment.checkoutUrl,'https://rzp.io/rzp/TestCheckout');
    assert.equal(payment.upgrade.stage,'checkout');
    current.state.paymentLink.short_url='https://rzp.io:8080/rzp/TestCheckout';
    assert.equal((await customer(path+'/payment',payConsent)).status,503);
    assert.equal(current.state.requests.filter(req=>req.method==='POST'&&req.path==='/v1/payment_links').length,1);
    assert.equal((await (await customer(path+'/cancel',{})).json()).upgrade.stage,'closed');
    assert.equal(current.state.predecessor.status,'active');
    assert.equal(current.state.intent.applied_at,undefined);
    assert.equal((await (await customer()).json()).upgrade.stage,'closed');
    const configured=process.env.SUPABASE_URL;
    process.env.SUPABASE_URL='https://wrong.supabase.co';
    assert.deepEqual(await (await customer()).json(),{available:false,upgrade:null});
    assert.equal((await customer('/quote',{targetPlanId:quote.target_plan_version})).status,404);
    process.env.SUPABASE_URL=configured;
    console.log('PASS owner-only staged exact quote, separate consent, verified checkout URL, replay, and cancellation recovery');

    current=fixture();
    await current.run();
    await preparePredecessorHold(owner,current.deps);
    const authEvent={payload:{subscription:{entity:{id:validRemote.id,status:'authenticated',paid_count:1}}}};
    assert.equal((await post('subscription.authenticated',{...authEvent,signed:false})).status,401);
    assert.equal((await post('subscription.authenticated',authEvent)).status,503,'read-back must confirm authorization');
    assert.equal(current.state.subscriptionReceipts.size,0);
    current.state.remote={...authenticated};
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='false';
    assert.equal((await post('subscription.authenticated',authEvent)).status,200);
    assert.equal((await post('subscription.authenticated',authEvent)).status,200);
    assert.ok(current.state.intent.mandate_authorization_verified_at);
    assert.equal(current.state.subscriptionReceipts.size,1);
    assert.deepEqual(await (await customer()).json(),{available:false,upgrade:null});
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='true';
    assert.equal((await (await customer()).json()).upgrade.stage,'payment');
    assert.equal(current.state.paymentLink,undefined);
    console.log('PASS signed and recovered upgrade mandate authorization requires Razorpay read-back and separate payment consent');

    current=await pausedUpgrade();
    current.state.linkTimeout=true;
    await assert.rejects(prepareProration(owner,paymentTerms,current.deps),/fixture_link_timeout/);
    assert.equal(current.state.intent.proration_link_id,undefined);
    assert.equal((await post('payment_link.paid',{signed:false})).status,401);
    assert.equal((await post('payment_link.expired',{id:'plink_Other',reference:'external'})).status,200);
    assert.equal((await post('payment_link.paid',{id:'bad'})).status,400);
    assert.equal(current.state.receipts.size,0);
    const created=current.state.paymentLink.created_at;
    Object.assign(current.state.paymentLink,{status:'paid',amount_paid:quote.total_paise,order_id:'order_Proration',
      updated_at:created,payments:[{status:'captured',payment_id:'pay_Proration',amount:quote.total_paise,created_at:created}]});
    current.state.prorationPayment={...capturedLink.state.prorationPayment,created_at:created};
    current.state.receiptFails=true;
    assert.equal((await post('payment_link.expired')).status,503);
    assert.equal(current.state.intent.proration_outcome,'captured');
    assert.equal(current.state.intent.abort_requested_at,undefined);
    current.state.receiptFails=false;
    assert.equal((await post('payment_link.expired')).status,200);
    assert.equal(current.state.receipts.size,1);
    const calls=current.state.requests.length;
    assert.equal((await post('payment_link.expired',{eventId:'header-changed'})).status,200);
    assert.equal(current.state.requests.length,calls);
    assert.equal([...current.state.receipts.values()][0].eventId,'original');
    assert.equal(await webhooks.matchesVerifiedOrder(current.deps.db,{event:'payment.captured',payload:{
      payment:{entity:{id:'pay_Proration',order_id:'order_Proration'}}
    }},'order_Proration'),true);
    assert.equal(await webhooks.matchesVerifiedOrder(current.deps.db,{event:'payment.captured',payload:{
      payment:{entity:{id:'pay_Foreign',order_id:'order_Proration'}}
    }},'order_Proration'),false);

    current=await pausedUpgrade();
    await prepareProration(owner,paymentTerms,current.deps);
    assert.equal((await post('payment_link.cancelled')).status,503);
    assert.equal(current.state.intent.abort_requested_at,undefined);
    Object.assign(current.state.paymentLink,{status:'partially_paid',amount_paid:1});
    assert.equal((await post('payment_link.partially_paid')).status,200);
    assert.equal([...current.state.receipts.values()][0].result,'partial_review');
    assert.equal(current.state.intent.proration_outcome,undefined);
    Object.assign(current.state.paymentLink,{status:'cancelled',amount_paid:0,cancelled_at:current.state.paymentLink.created_at});
    assert.equal((await post('payment_link.cancelled')).status,503);
    assert.equal(current.state.intent.abort_requested_at,undefined);
    current=await pausedUpgrade();
    await prepareProration(owner,paymentTerms,current.deps);
    Object.assign(current.state.paymentLink,{status:'cancelled',cancelled_at:current.state.paymentLink.created_at});
    assert.equal((await post('payment_link.paid')).status,503);
    assert.equal(current.state.intent.abort_requested_at,undefined);
    const beforeClosure=current.state.requests.length;
    assert.equal((await post('payment_link.cancelled')).status,200);
    assert.equal(current.state.intent.proration_outcome,'cancelled');
    assert.ok(current.state.intent.abort_requested_at);
    assert.equal(current.state.requests.slice(beforeClosure).some(r=>r.method==='POST'),false);
    assert.equal(current.state.receipts.size,1);

    current=await capturedWithoutWebhook();
    current.state.prorationPayment.amount_refunded=100;
    current.state.prorationRefund={id:'rfnd_Proration',payment_id:'pay_Proration',status:'processed',amount:100,currency:'INR'};
    const refundPayload={refund:{entity:{...current.state.prorationRefund}}};
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='false';
    const beforeRefundEvidence=current.state.requests.length;
    assert.equal((await post('refund.processed',{payload:refundPayload,signed:false})).status,401);
    assert.equal((await post('refund.processed',{payload:refundPayload})).status,200);
    assert.equal(current.state.intent.proration_outcome,'captured');
    assert.equal(current.state.intent.proration_financial_review_reason,'refund');
    assert.equal(current.state.requests.filter(r=>r.path==='/v1/orders/order_Proration').length,1);
    assert.equal((await post('refund.processed',{payload:refundPayload})).status,200);
    assert.equal(current.state.requests.filter(r=>r.path==='/v1/orders/order_Proration').length,1);
    current.state.prorationRefund.amount=101;
    assert.equal((await post('refund.processed',{payload:refundPayload})).status,503);
    assert.equal(current.state.dbWrites.filter(w=>w.name==='record_verified_paid_upgrade_refund').length,2);
    assert.ok(current.state.requests.slice(beforeRefundEvidence).every(req=>req.method==='GET'));
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='true';
    await assert.rejects(applyVerifiedUpgrade(owner,current.deps),/paid_upgrade_application_requires_review/);
    assert.equal(await recover(owner,current.deps),'review');
    assert.ok(current.state.intent.paid_handoff_candidate_closed_at);

    current=await capturedWithoutWebhook();
    Object.assign(current.state.prorationPayment,{status:'refunded',captured:false,amount_refunded:quote.total_paise});
    current.state.prorationRefund={id:'rfnd_Proration',payment_id:'pay_Proration',status:'processed',
      amount:quote.total_paise,currency:'INR'};
    const fullRefund=await post('refund.processed',{payload:{refund:{entity:{...current.state.prorationRefund}}}});
    assert.equal(fullRefund.status,200);
    assert.equal(current.state.intent.proration_outcome,'captured');
    assert.equal(current.state.intent.proration_financial_review_reason,'refund');
    assert.equal(current.state.intent.applied_at,undefined);

    current=await capturedWithoutWebhook();
    current.state.prorationDispute={id:'disp_Proration',payment_id:'pay_Proration',amount:100,
      phase:'chargeback',status:'lost',amount_deducted:100,currency:'INR'};
    const disputePayload={dispute:{entity:{id:'disp_Proration',payment_id:'pay_Proration',status:'open',amount:1}}};
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='false';
    const beforeDisputeEvidence=current.state.requests.length;
    assert.equal((await post('payment.dispute.created',{payload:disputePayload,signed:false})).status,401);
    assert.equal((await post('payment.dispute.created',{payload:disputePayload})).status,200);
    const observation=current.state.dbWrites.find(w=>w.name==='record_verified_paid_upgrade_dispute');
    assert.equal(observation.args.p_status,'lost');
    assert.equal(observation.args.p_amount,100);
    assert.equal(current.state.intent.proration_financial_review_reason,'dispute');
    assert.equal(current.state.intent.applied_at,undefined);
    assert.ok(current.state.requests.slice(beforeDisputeEvidence).every(req=>req.method==='GET'));
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='true';
    current=await capturedWithoutWebhook();
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='false';
    const requestsBeforePause=current.state.requests.length;
    assert.deepEqual(await (await customer()).json(),{available:false,upgrade:null});
    assert.equal((await customer(path+'/payment',payConsent)).status,404);
    await assert.rejects(applyVerifiedUpgrade(owner,current.deps),/paid_upgrade_unavailable/);
    await assert.rejects(recoverClaimedUpgrade({ quoteId },current.deps),/paid_upgrade_unavailable/);
    assert.equal((await post('payment_link.paid',{signed:false})).status,401);
    assert.equal((await post('payment_link.paid')).status,200);
    assert.equal(current.state.intent.proration_outcome,'captured','pausing checkout must preserve late capture evidence');
    assert.equal(current.state.receipts.size,1);
    assert.equal((await post('payment_link.paid')).status,200);
    assert.equal(current.state.receipts.size,1);
    assert.equal(current.state.intent.applied_at,undefined);
    assert.ok(current.state.requests.slice(requestsBeforePause).every(req=>req.method==='GET'));
    current=fixture();
    const adjustments=require('../services/paidUpgradeFinancialReview.service');
    assert.equal(await adjustments.recordRefund({event:'refund.processed',payload:refundPayload}),false);
    assert.deepEqual(current.state.requests,[],'unrelated paid adjustments must bypass paused upgrade callbacks');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
  console.log('PASS signed proration webhook identity, stale events, retry and receipt deduplication');

  const config={
    NODE_ENV:'staging',BILLING_TEST_ENABLED:'true',AI_TRIAL_METERING_ENABLED:'true',
    AI_WALLET_FOUNDATION_ENABLED:'true',BILLING_TEST_PAID_UPGRADE_ENABLED:'true',
    SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co/',SUPABASE_SERVICE_ROLE_KEY:'fixture',
    RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'
  };
  assert.equal(stagingEnabled(config),true);
  assert.equal(stagingEnabled({...config,SUPABASE_URL:'https://other.supabase.co'}),false);
  assert.equal(stagingEnabled({...config,RAZORPAY_KEY_ID:'rzp_live_fixture'}),false);
  assert.equal(stagingEnabled({...config,NODE_ENV:'production'}),false);
  const jobs=[{quote_id:randomUUID(),period_end:new Date(Date.now()+3600000).toISOString()},
    {quote_id:randomUUID(),period_end:new Date(Date.now()-3600000).toISOString()},
    {quote_id:randomUUID(),period_end:new Date(Date.now()+3600000).toISOString()}].map(
    job=>({...job,brand_id:owner.brandId,owner_user_id:owner.userId}));
  let currentLease;
  let jobIndex=0;
  const completions=[];
  const worker=createRecoveryWorker({
    db:{async rpc(name,args){
      if(name==='claim_paid_upgrade_recovery'){
        currentLease=args.p_lease;
        assert.match(currentLease,/^[a-f0-9-]+$/);
        return {data:jobs[jobIndex]?[jobs[jobIndex++]]:[]};
      }
      assert.equal(name,'finish_paid_upgrade_recovery');
      assert.equal(args.p_lease,currentLease);
      completions.push(args);
      return {data:true};
    }},
    recover:async({quoteId})=>{
      if(quoteId!==jobs[2].quote_id) throw new Error('fixture provider failure');
      return 'waiting';
    },
    report:()=>{}
  });
  await Promise.all([worker.drain(),worker.drain()]);
  assert.deepEqual(completions.map(x=>x.p_result),['retry','review','waiting']);
  worker.stop();
  await worker.drain();
  assert.equal(completions.length,3);
  console.log('PASS bounded recovery worker serializes drains and separates retry from overdue review');
  console.log('PASS paid upgrade abort handles ambiguous writes, rate limiting and customer cancellation');
  console.log('PASS paid upgrade authorization matches bound mandate, blocks recurring charges and keeps capture separate');
  console.log('PASS paid upgrade mandate anchor, independent read-back, no duplicate POST after timeout and stage-only access');
})().catch(error=>{console.error(error);process.exitCode=1;});
