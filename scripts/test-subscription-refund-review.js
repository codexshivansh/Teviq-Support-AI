const assert = require('node:assert/strict');
const { recordProcessedRefund } = require('../services/subscriptionRefundReview.service');

(async () => {
  const claimed = { id: 'rfnd_fixture', payment_id: 'pay_fixture', status: 'processed', amount: 100, currency: 'INR' };
  const event = { event: 'refund.processed', payload: { refund: { entity: claimed } } };
  const ledger = { invoice_id: 'inv_fixture', amount_paise: 99900 };
  const expectedPayment = {
    id: claimed.payment_id, invoice_id: ledger.invoice_id, amount: ledger.amount_paise,
    currency: 'INR', status: 'captured', amount_refunded: 100, order_id: 'order_fixture'
  };
  const providerInvoice={id:'inv_fixture',subscription_id:'sub_fixture',payment_id:claimed.payment_id,
    order_id:'order_fixture',status:'paid',amount_paid:99900,amount:99900,currency:'INR',billing_start:1,billing_end:2};
  let invoice=providerInvoice;
  let current=null;
  let replacement=null;
  let historical=[];
  let pendingOutcome='recorded';
  let pendingWrites=0;
  let row = ledger;
  let refund = claimed;
  let payment = expectedPayment;
  let writes = 0;
  const startAt = '2026-11-21T00:00:00Z';
  let remotePlan = 'plan_old';
  const gateway = {
    get: async id => ({id,plan_id:remotePlan,quantity:1,start_at:Date.parse(startAt)/1000}),
    invoice: async id => { assert.equal(id, ledger.invoice_id); return invoice; },
    refund: async (paymentId, refundId) => {
      assert.equal(paymentId, claimed.payment_id);
      assert.equal(refundId, claimed.id);
      return refund;
    },
    payment: async id => {
      assert.equal(id, claimed.payment_id);
      return payment;
    }
  };
  const db = {
    from(table) {
      return {
        select() { return this; },
        eq(key, value) {
          assert.equal(key, table==='billing_subscription_payments'?'payment_id':'provider_subscription_id');
          assert.equal(value, table==='billing_subscription_payments'?claimed.payment_id:'sub_fixture');
          return this;
        },
        is() { return this; },
        async maybeSingle() { return { data: table==='billing_subscription_payments'?row:
          table==='billing_subscriptions'?current:replacement, error: null }; }
      };
    },
    async rpc(name, args) {
      if (name==='list_paid_upgrade_mandates') {
        assert.deepEqual(args,{p_subscription:null,p_provider:'sub_fixture'});
        return {data:historical};
      }
      if (name==='record_unposted_subscription_refund') {
        assert.deepEqual(args,{p_id:'local',p_provider:'sub_fixture',p_invoice:ledger.invoice_id,
          p_payment:claimed.payment_id,p_refund:claimed.id,p_payment_amount:99900,p_refund_amount:100,
          p_currency:'INR',p_cumulative_refunded:100});
        pendingWrites++;
        if (pendingOutcome==='payment_already_posted') row=ledger;
        return {data:pendingOutcome};
      }
      assert.equal(name, 'record_verified_subscription_refund');
      assert.deepEqual(args, {
        p_refund: claimed.id, p_payment: claimed.payment_id, p_invoice: ledger.invoice_id,
        p_amount: claimed.amount, p_currency: 'INR', p_cumulative_refunded: payment.amount_refunded
      });
      writes += 1;
      return { data: 'recorded', error: null };
    }
  };
  assert.equal(await recordProcessedRefund(event, db, gateway), true);
  for (const patch of [{ invoice_id: 'inv_wrong' }, { amount_refunded: 0 }, { amount_refunded: 100000 },
    { currency: 'USD' }, { status: 'authorized' }]) {
    payment = { ...expectedPayment, ...patch };
    await assert.rejects(recordProcessedRefund(event, db, gateway), /refund_.*evidence_mismatch/);
  }
  payment = expectedPayment;
  for (const patch of [{ payment_id: 'pay_wrong' }, { amount: 1 }, { status: 'pending' }]) {
    refund = { ...claimed, ...patch };
    await assert.rejects(recordProcessedRefund(event, db, gateway), /refund_evidence_mismatch/);
  }
  row = null;
  refund = claimed;
  assert.equal(await recordProcessedRefund(event, db, gateway), false);
  assert.equal(writes, 1);
  current={id:'local'};
  invoice={...providerInvoice,order_id:'order_foreign'};
  await assert.rejects(recordProcessedRefund(event,db,gateway),/unposted_subscription_refund_evidence_mismatch/);
  assert.equal(pendingWrites,0);
  invoice=providerInvoice;
  assert.equal(await recordProcessedRefund(event,db,gateway),true);
  current=null;
  replacement={subscription_id:'local'};
  pendingOutcome='payment_already_posted';
  assert.equal(await recordProcessedRefund(event,db,gateway),true);
  assert.equal(writes,2,'a concurrent payment write reuses the posted refund ledger path');
  assert.equal(pendingWrites,2);
  process.env.NODE_ENV='staging';
  process.env.BILLING_TEST_ENABLED='true';
  process.env.AI_TRIAL_METERING_ENABLED='true';
  Object.assign(process.env,{BILLING_TEST_PAID_UPGRADE_ENABLED:'false',
    SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture',
    RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'});
  row=null;
  replacement=null;
  pendingOutcome='recorded';
  historical=[{kind:'paid_upgrade_predecessor',provider_id:'sub_fixture',subscription_id:'local',
    plan_id:'plan_old',start_at:startAt}];
  remotePlan='plan_other';
  await assert.rejects(recordProcessedRefund(event,db,gateway),/did not match the paid upgrade history/);
  remotePlan='plan_old';
  assert.equal(await recordProcessedRefund(event,db,gateway),true);
  assert.equal(pendingWrites,3);
  console.log('PASS subscription refunds verify provider evidence before and after payment posting');
})().catch(error => { console.error(error); process.exitCode = 1; });
