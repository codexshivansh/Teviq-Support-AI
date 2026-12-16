const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { prepare, verifyAuthorization } = require('../services/paidUpgradeMandate.service');

const quoteId = randomUUID();
const subscriptionId = randomUUID();
const owner = { brandId: 'upgrade-qa', userId: 'owner', quoteId };
const now = Math.floor(Date.now()/1000);
const startAt = now + 86400;
const expireBy = now + 600;
const quote = {
  id: quoteId, subscription_id: subscriptionId, owner_user_id: owner.userId,
  target_plan_version: 'standard-test-v1', target_amount_paise: 249900, currency: 'INR',
  provider_subscription_id: 'sub_Previous', period_end: new Date(startAt*1000).toISOString(),
  expires_at: new Date(expireBy*1000+123).toISOString()
};
const initial = { quote_id: quoteId, subscription_id: subscriptionId, target_provider_plan_id: 'plan_Standard' };
const validRemote = {
  id: 'sub_New', plan_id: 'plan_Standard', start_at: startAt, expire_by: expireBy, created_at: now,
  quantity: 1, paid_count: 0, status: 'created',
  notes: { teviq_upgrade_quote_id: quoteId, teviq_subscription_id: subscriptionId }
};

function fixture() {
  const state = { intent: { ...initial }, remote: {...validRemote}, list: [], invoices: [], requests: [], dbWrites: [] };
  const db = {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(col,value) { filters[col]=value; return this; },
        async single() {
          const row = {
            billing_subscriptions: { id:subscriptionId, brand_id:owner.brandId, owner_user_id:owner.userId },
            billing_paid_upgrade_quotes: quote,
            billing_paid_upgrade_intents: state.intent
          }[table];
          return row && Object.entries(filters).every(([key,value])=>row[key]===value)
            ? {data:{...row}} : {error:new Error('fixture_not_found')};
        }
      };
    },
    async rpc(name,args) {
      state.dbWrites.push({name,args});
      assert.equal(args.p_quote, quoteId);
      assert.equal(args.p_brand, owner.brandId);
      assert.equal(args.p_owner, owner.userId);
      if (name==='claim_paid_upgrade_mandate_creation') {
        if (state.intent.provider_create_claimed_at) return {data:'already_claimed'};
        state.intent.provider_create_claimed_at = new Date().toISOString();
        return {data:'claimed'};
      }
      if (name==='record_paid_upgrade_mandate_authorization') {
        assert.equal(args.p_provider_subscription,validRemote.id);
        assert.equal(args.p_provider_charge_at,quote.period_end);
        assert.equal(args.p_paid_count,0);
        state.intent.mandate_authorization_verified_at ||= new Date().toISOString();
        return {data:{...state.intent}};
      }
      assert.equal(name,'bind_paid_upgrade_mandate');
      assert.equal(args.p_provider_subscription,validRemote.id);
      assert.equal(args.p_paid_count,0);
      state.intent.provider_subscription_id = args.p_provider_subscription;
      state.intent.provider_created_at = args.p_provider_created;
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
      if (url.pathname==='/v1/subscriptions'&&options.method==='POST') {
        if (state.timeout) throw new Error('fixture_timeout');
        return {ok:true,json:async()=>({id:validRemote.id})};
      }
      if (url.pathname==='/v1/subscriptions'&&options.method==='GET') {
        return {ok:true,json:async()=>({items:state.list})};
      }
      if (url.pathname==='/v1/invoices') {
        assert.equal(url.searchParams.get('subscription_id'),validRemote.id);
        return {ok:true,json:async()=>({items:state.invoices})};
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
  process.env.NODE_ENV='staging';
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
  const verified=await verify();
  assert.ok(verified.authorization.mandate_authorization_verified_at);
  assert.equal(verified.status,'authenticated');
  fresh.state.invoices=[{id:'inv_Nominal',subscription_id:validRemote.id,status:'paid',
    amount:500,currency:'INR',amount_paid:500,amount_due:0,payment_id:'pay_Nominal',order_id:'order_Nominal'}];
  fresh.state.payment.order_id='order_Nominal';
  assert.deepEqual(await verify(),verified);
  fresh.state.invoices.push({...fresh.state.invoices[0],id:'inv_DuplicateNominal'});
  await assert.rejects(verify(),/paid_upgrade_unexpected_mandate_invoice/);
  assert.equal(fresh.state.requests.filter(r=>r.method==='POST').length,1);
  console.log('PASS paid upgrade authorization matches bound mandate, blocks recurring charges and keeps capture separate');
  console.log('PASS paid upgrade mandate anchor, independent read-back, no duplicate POST after timeout and stage-only access');
})().catch(error=>{console.error(error);process.exitCode=1;});
