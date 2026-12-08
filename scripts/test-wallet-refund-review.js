const assert = require('node:assert/strict');
const { markProcessedRefundForReview } = require('../services/walletRefundReview.service');

const refund = { id: 'rfnd_fixture', status: 'processed', payment_id: 'pay_fixture', amount: 100, currency: 'INR' };
const event = { event: 'refund.processed', payload: { refund: { entity: refund } } };
const recordedRecharge = {
  id: 'recharge-a', provider_order_id: 'order_fixture', provider_payment_id: 'pay_fixture',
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

const gateway = {
  async payment(id) { assert.equal(id, refund.payment_id); return payment; },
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
    let patch;
    const query = {
      select() { return this; },
      eq(key, value) { filters.push(current => current[key] === value); return this; },
      in(key, values) { filters.push(current => values.includes(current[key])); return this; },
      or(filter) {
        assert.equal(filter, 'provider_payment_id.is.null,provider_payment_id.eq.pay_fixture');
        filters.push(current => current.provider_payment_id === null || current.provider_payment_id === payment.id);
        return this;
      },
      maybeSingle() { return this; },
      update(value) { patch = value; return this; },
      then(resolve) {
        if (patch && beforeUpdate) beforeUpdate();
        const match = row && filters.every(filter => filter(row));
        if (patch && match) { row = { ...row, ...patch }; writes++; }
        return Promise.resolve({ data: !patch && match ? row : null, error: null }).then(resolve);
      }
    };
    return query;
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
  await mark();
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
  console.log('PASS verified wallet refunds, unposted order linkage, replay and concurrent different payment');
})().catch(error => { console.error(error); process.exitCode = 1; });
