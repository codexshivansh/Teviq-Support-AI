const assert = require('node:assert/strict');
const { markProcessedRefundForReview, markDisputeForReview, reverseFullRefund, reverseScopedFullRefund } = require('../services/walletRefundReview.service');

const refund = { id: 'rfnd_fixture', status: 'processed', payment_id: 'pay_fixture', amount: 100, currency: 'INR' };
const event = { event: 'refund.processed', payload: { refund: { entity: refund } } };
const recordedRecharge = {
  id: 'recharge-a', brand_id: 'stage-recharge', provider_order_id: 'order_fixture', provider_payment_id: 'pay_fixture',
  status: 'paid', total_paise: 11800, currency: 'INR', review_required: false
};
let row = recordedRecharge;
let payment = {
  id: 'pay_fixture', order_id: 'order_fixture', status: 'captured',
  amount: 11800, currency: 'INR', amount_refunded: 100
};
let reportedRefund = refund;
let writes = 0;
let beforeUpdate;
let dispute={id:'disp_fixture',payment_id:'pay_fixture',amount:11800,currency:'INR',status:'open',phase:'chargeback'};
const disputeEvent={event:'payment.dispute.created',payload:{dispute:{entity:dispute}}};
let disputeWrites=0;
let reversals=0;
let signedEvidenceMissing = false;
let refundList = [];
let refundLookupFailed = false;
const recovered = [];

const gateway = {
  async payment(id) { assert.equal(id, refund.payment_id); return payment; },
  async order(id) {
    assert.equal(id, 'order_fixture');
    return { id, receipt: recordedRecharge.id, status: 'paid', amount: 11800, amount_paid: 11800, amount_due: 0, currency: 'INR' };
  },
  async dispute(id) { assert.equal(id, 'disp_fixture'); return dispute; },
  async refundsForPayment(paymentId) {
    assert.equal(paymentId, refund.payment_id);
    assert.deepEqual(recovered.at(-1), [null, null], 'the review hold is written before querying Razorpay');
    if (refundLookupFailed) throw new Error('provider lookup unavailable');
    return refundList;
  },
  async refund(paymentId, refundId) {
    assert.equal(paymentId, refund.payment_id);
    assert.equal(refundId, refund.id);
    return reportedRefund;
  }
};
const db = {
  from(table) {
    assert.equal(table, 'ai_wallet_recharges');
    const filters = [];
    const query = {
      select() { return this; },
      eq(key, value) { filters.push(current => current[key] === value); return this; },
      in(key, values) { filters.push(current => values.includes(current[key])); return this; },
      maybeSingle() { return this; },
      then(resolve) {
        const match = row && filters.every(filter => filter(row));
        return Promise.resolve({ data: match ? row : null, error: null }).then(resolve);
      }
    };
    return query;
  },
  async rpc(name, args) {
    if (name === 'record_verified_wallet_recharge_dispute') {
      assert.deepEqual(args, {
        p_recharge:recordedRecharge.id,p_order:'order_fixture',p_payment:'pay_fixture',p_dispute:'disp_fixture',
        p_gross:11800,p_amount:11800,p_currency:'INR',p_status:'open',p_phase:'chargeback',p_deducted:null
      });
      disputeWrites++;
      return {data:'recorded'};
    }
    if (name === 'reverse_verified_full_wallet_recharge_refund') {
      assert.deepEqual(args,{
        p_recharge:recordedRecharge.id,p_brand:'stage-recharge',p_order:'order_fixture',p_payment:'pay_fixture',
        p_currency:'INR',p_gross:11800,p_operator:'stage-admin'
      });
      if (signedEvidenceMissing) return { data: 'incomplete_processed_refunds' };
      reversals++;
      return {data:reversals===1?'reversed':'already_reversed'};
    }
    if (name === 'recover_full_wallet_recharge_refund') {
      const { p_refund_ids, p_refund_paise, ...identity } = args;
      assert.deepEqual(identity, {
        p_recharge:recordedRecharge.id,p_brand:'stage-recharge',p_order:'order_fixture',p_payment:'pay_fixture',
        p_currency:'INR',p_gross:11800,p_operator:'stage-admin'
      });
      recovered.push([p_refund_ids,p_refund_paise]);
      return { data:p_refund_ids ? 'reversed' : 'incomplete_processed_refunds' };
    }
    if (payment.refund_status === 'full') {
      assert.equal(name, 'record_verified_wallet_refund');
      assert.equal(args.p_refund_amount,11800);
      return {data:'recorded'};
    }
    assert.equal(name, 'record_verified_wallet_refund');
    assert.deepEqual(args, {
      p_recharge: recordedRecharge.id, p_order: 'order_fixture', p_payment: 'pay_fixture', p_refund: 'rfnd_fixture',
      p_payment_amount: 11800, p_refund_amount: 100, p_currency: 'INR', p_cumulative_refunded: 100
    });
    if (beforeUpdate) beforeUpdate();
    if (row.provider_payment_id && row.provider_payment_id !== payment.id) return { data: 'not_applicable' };
    if (row.review_required) return { data: 'already_recorded' };
    row = { ...row, review_required: true, review_reason: 'processed_refund_webhook' };
    writes++;
    return { data: 'recorded' };
  }
};

(async () => {
  const mark = (payload = event) => markProcessedRefundForReview(payload, db, gateway);
  assert.equal(await mark({ event: 'refund.failed' }), false);
  assert.equal(row.review_required, false);
  assert.equal(await mark(), true);
  assert.equal(row.review_reason, 'processed_refund_webhook');
  assert.equal(await mark(), true);
  assert.equal(writes, 1, 'a processed refund replay leaves the original review intact');

  row = { ...recordedRecharge, status: 'order_created', provider_payment_id: null };
  assert.equal(await mark(), true);
  assert.equal(row.review_required, true, 'an unposted recharge is located through its verified provider order');
  assert.equal(row.provider_payment_id, null, 'refund verification must never post a credit');

  row = { ...recordedRecharge, status: 'order_created', provider_payment_id: null };
  beforeUpdate = () => { row = { ...recordedRecharge, provider_payment_id: 'pay_another' }; };
  assert.equal(await mark(), false);
  assert.equal(row.review_required, false, 'concurrent posting of a different payment does not freeze valid credits');
  beforeUpdate = undefined;

  row = recordedRecharge;
  reportedRefund = { ...refund, amount: 1 };
  await assert.rejects(mark(), /processed_refund_evidence_mismatch/);
  assert.equal(row.review_required, false);
  reportedRefund = refund;
  payment = { ...payment, amount_refunded: 0 };
  await assert.rejects(mark(), /refund_payment_evidence_mismatch/);
  payment = { ...payment, amount_refunded: 100, order_id: 'order_other' };
  assert.equal(await mark(), false, 'a payment from another order cannot freeze the recharge');
  await assert.rejects(mark({ ...event, payload: { refund: { entity: { ...refund, payment_id: 'bad' } } } }), /invalid_refund_payment/);
  payment={...payment,order_id:'order_fixture',captured:true};
  assert.equal(await markDisputeForReview(disputeEvent,db,gateway),true);
  assert.equal(disputeWrites,1);
  dispute={...dispute,currency:'USD'};
  await assert.rejects(markDisputeForReview(disputeEvent,db,gateway),/dispute_evidence_mismatch/);
  assert.equal(disputeWrites,1);

  Object.assign(process.env,{NODE_ENV:'staging',SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY:'fixture',BILLING_TEST_ENABLED:'true',WALLET_RECHARGE_TEST_ENABLED:'true',
    WALLET_RECHARGE_TEST_BRAND:'stage-recharge',RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'});
  const reverse=(update={})=>reverseFullRefund({rechargeId:recordedRecharge.id,operatorUserId:'stage-admin',...update},{db,gateway});
  await assert.rejects(reverse({refundId:'another'}),/invalid_wallet_refund_id/);
  assert.equal(await reverse(),'provider_refund_not_full');
  assert.equal(reversals,0);
  payment={...payment,status:'refunded',refund_status:'full',amount_refunded:11800};
  reportedRefund={...refund,amount:11800,status:'pending'};
  await assert.rejects(reverse({refundId:refund.id}),/processed_refund_evidence_mismatch/);
  assert.equal(reversals,0);
  reportedRefund={...reportedRefund,status:'processed'};
  assert.equal(await reverse({refundId:refund.id}),'reversed');
  assert.equal(await reverse(),'already_reversed');
  signedEvidenceMissing = true;
  const firstPart = { ...refund, amount: 100 };
  const secondPart = { ...refund, id: 'rfnd_remainder', amount: 11700 };
  refundList = [firstPart, { ...secondPart, status: 'pending' }];
  assert.equal(await reverse(),'incomplete_processed_refunds');
  assert.deepEqual(recovered, [[null,null]]);
  refundLookupFailed = true;
  await assert.rejects(reverse(), /provider lookup unavailable/);
  assert.deepEqual(recovered, [[null,null],[null,null]]);
  refundLookupFailed = false;
  refundList = [firstPart, secondPart];
  assert.equal(await reverse(),'reversed');
  assert.deepEqual(recovered.at(-1), [[firstPart.id,secondPart.id],[100,11700]]);
  const scopedCalls = [];
  let denyOperation = 'record_verified_wallet_refund_as_platform_owner';
  let denyFinalRecovery = false;
  const scopedDb = {
    from: db.from,
    rpc: async (name, args) => {
      assert.equal(args.p_operator, 'stage-admin');
      assert.match(name, /_as_platform_owner$/);
      scopedCalls.push(name);
      if (name === denyOperation || (denyFinalRecovery && args.p_refund_ids)) return { data: 'platform_owner_required' };
      if (name === 'reverse_wallet_recharge_refund_as_platform_owner' || name === 'recover_wallet_recharge_refund_as_platform_owner') {
        return { data: 'incomplete_processed_refunds' };
      }
      return { data: 'recorded' };
    }
  };
  const scopedReverse = extra => reverseFullRefund({
    rechargeId: recordedRecharge.id, operatorUserId: 'stage-admin', requirePlatformOwner: true, ...extra
  }, { db: scopedDb, gateway: {
    ...gateway, async refundsForPayment(id) { assert.equal(id, refund.payment_id); assert.equal(denyFinalRecovery, true); return refundList; }
  } });
  assert.equal(await scopedReverse({ refundId: refund.id }), 'platform_owner_required');
  assert.deepEqual(scopedCalls.splice(0), ['record_verified_wallet_refund_as_platform_owner']);
  denyOperation = 'reverse_wallet_recharge_refund_as_platform_owner';
  assert.equal(await scopedReverse(), 'platform_owner_required');
  assert.deepEqual(scopedCalls.splice(0), ['reverse_wallet_recharge_refund_as_platform_owner']);
  denyOperation = 'recover_wallet_recharge_refund_as_platform_owner';
  assert.equal(await scopedReverse(), 'platform_owner_required');
  assert.deepEqual(scopedCalls.splice(0), [
    'reverse_wallet_recharge_refund_as_platform_owner', 'recover_wallet_recharge_refund_as_platform_owner'
  ]);
  denyOperation = null;
  denyFinalRecovery = true;
  assert.equal(await scopedReverse(), 'platform_owner_required');
  assert.deepEqual(scopedCalls, [
    'reverse_wallet_recharge_refund_as_platform_owner', 'recover_wallet_recharge_refund_as_platform_owner',
    'recover_wallet_recharge_refund_as_platform_owner'
  ]);
  const delegate = { brandId: recordedRecharge.brand_id, rechargeId: recordedRecharge.id, operatorUserId: "user_QaDelegate" };
  const grantId = "00000000-0000-4000-8000-000000000022";
  let permittedTarget = null;
  let scopeDisappeared = false;
  let gatewayReads = 0;
  const delegationCalls = [];
  const delegateDb = { async rpc(name, args) {
    delegationCalls.push(name);
    assert.equal(args.p_actor, delegate.operatorUserId);
    assert.equal(args.p_brand, delegate.brandId);
    if (name === "read_scoped_wallet_refund_target") return { data: permittedTarget };
    assert.equal(name, "recover_scoped_wallet_recharge_refund");
    assert.equal(args.p_delegation, grantId);
    assert.equal(args.p_recharge, recordedRecharge.id);
    if (!args.p_refund_ids) return { data: "incomplete_processed_refunds" };
    assert.deepEqual(args.p_refund_ids, [firstPart.id, secondPart.id]);
    assert.deepEqual(args.p_refund_paise, [100, 11700]);
    return { data: scopeDisappeared ? "wallet_refund_permission_required" : "reversed" };
  } };
  const delegateGateway = {
    payment: async id => { gatewayReads++; return gateway.payment(id); },
    order: gateway.order,
    refundsForPayment: async () => [firstPart, secondPart]
  };
  const reconcileScoped = () => reverseScopedFullRefund(delegate, { db: delegateDb, gateway: delegateGateway });
  assert.deepEqual(await reconcileScoped(), { status: "wallet_refund_permission_required" });
  assert.equal(gatewayReads, 0);
  permittedTarget = {
    brandId: delegate.brandId, rechargeId: delegate.rechargeId, providerOrderId: "order_fixture", providerPaymentId: "pay_fixture",
    totalPaise: "11800", currency: "INR", delegationId: grantId, refundReversed: true
  };
  assert.deepEqual(await reconcileScoped(), { status: "already_reversed", delegationId: grantId });
  assert.equal(gatewayReads, 0);
  permittedTarget.refundReversed = false;
  scopeDisappeared = true;
  assert.deepEqual(await reconcileScoped(), { status: "wallet_refund_permission_required", delegationId: grantId });
  assert.deepEqual(delegationCalls.slice(-3), [
    "read_scoped_wallet_refund_target", "recover_scoped_wallet_recharge_refund", "recover_scoped_wallet_recharge_refund"
  ]);
  scopeDisappeared = false;
  assert.deepEqual(await reconcileScoped(), { status: "reversed", delegationId: grantId });
  permittedTarget.brandId = "foreign-target";
  await assert.rejects(reconcileScoped(), /invalid_scoped_wallet_refund_target/);
  assert.equal(gatewayReads, 2);

  process.env.WALLET_RECHARGE_TEST_BRAND='another';
  assert.equal(await reverse(),'not_found');
  assert.equal(reversals,2);
  console.log('PASS verified wallet refunds, dispute identity, isolation and full refund reconciliation');

})().catch(error => { console.error(error); process.exitCode = 1; });
