const assert = require('node:assert/strict');
const { recordProcessedRefund } = require('../services/subscriptionRefundReview.service');

(async () => {
  const claimed = { id: 'rfnd_fixture', payment_id: 'pay_fixture', status: 'processed', amount: 100, currency: 'INR' };
  const event = { event: 'refund.processed', payload: { refund: { entity: claimed } } };
  const ledger = { invoice_id: 'inv_fixture', amount_paise: 99900 };
  const expectedPayment = {
    id: claimed.payment_id, invoice_id: ledger.invoice_id, amount: ledger.amount_paise,
    currency: 'INR', status: 'captured', amount_refunded: 100
  };
  let row = ledger;
  let refund = claimed;
  let payment = expectedPayment;
  let writes = 0;
  const gateway = {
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
      assert.equal(table, 'billing_subscription_payments');
      return {
        select() { return this; },
        eq(key, value) {
          assert.equal(key, 'payment_id');
          assert.equal(value, claimed.payment_id);
          return this;
        },
        async maybeSingle() { return { data: row, error: null }; }
      };
    },
    async rpc(name, args) {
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
    await assert.rejects(recordProcessedRefund(event, db, gateway), /subscription_refund_evidence_mismatch/);
  }
  payment = expectedPayment;
  for (const patch of [{ payment_id: 'pay_wrong' }, { amount: 1 }, { status: 'pending' }]) {
    refund = { ...claimed, ...patch };
    await assert.rejects(recordProcessedRefund(event, db, gateway), /subscription_refund_evidence_mismatch/);
  }
  row = null;
  assert.equal(await recordProcessedRefund(event, db, gateway), false);
  assert.equal(writes, 1);
  console.log('PASS subscription refunds require a matching captured invoice, refund ID and amount');
})().catch(error => { console.error(error); process.exitCode = 1; });
