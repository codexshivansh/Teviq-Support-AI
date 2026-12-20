const assert = require('node:assert/strict');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { settlementReportDay } = require('../services/razorpaySettlementEvidence.service');

const day = '2025-02-01';
const payment = {
  entity_id: 'pay_Capture1', type: 'payment', debit: 0, credit: 9700, amount: 10000,
  currency: 'INR', fee: 300, tax: 45, on_hold: false, settled: true, created_at: 1738380000,
  settled_at: 1738390000, settlement_id: 'setl_Sandbox1', payment_id: null,
  order_id: 'order_Example', notes: 'private note', settlement_utr: 'private bank reference'
};
const row = (index, changes) => ({ ...payment, entity_id: 'pay_Capture' + index, ...changes });
const page = items => ({ entity: 'collection', count: items.length, items });
function gateway(responses) {
  const seen = [];
  return {
    seen,
    client: createSubscriptionGateway({ keyId: 'rzp_test_Settlements', keySecret: 'testOnly', fetchImpl: async (raw, options) => {
      const url = new URL(raw);
      assert.equal(url.origin, 'https://api.razorpay.com');
      assert.equal(url.pathname, '/v1/settlements/recon/combined');
      assert.equal(options.method, 'GET');
      assert.equal(options.body, undefined);
      assert.equal(url.searchParams.get('year'), '2025');
      assert.equal(url.searchParams.get('month'), '02');
      assert.equal(url.searchParams.get('day'), '01');
      assert.equal(url.searchParams.get('count'), '1000');
      const next = responses[seen.length];
      seen.push(Number(url.searchParams.get('skip')));
      assert.ok(next);
      return { ok: next.httpStatus === undefined, status: next.httpStatus ?? 200, json: async () => next };
    } })
  };
}

async function main() {
  assert.throws(() => createSubscriptionGateway({ keyId: 'rzp_live_No', keySecret: 'not-authorized' }), /test_credentials_required/);
  assert.throws(() => settlementReportDay('2025-02-29'), /invalid_settlement_report_day/);
  assert.throws(() => settlementReportDay('2025-02-01&skip=0'), /invalid_settlement_report_day/);
  assert.throws(() => settlementReportDay('2025-02-02', new Date('2025-02-01T19:00:00Z')), /invalid_settlement_report_day/);

  const empty = gateway([page([])]);
  assert.deepEqual(await empty.client.settlementReport(day), []);
  assert.deepEqual(empty.seen, [0]);

  const fixture = gateway([page([
    payment, row(2, { type: 'refund', entity_id: 'rfnd_Example', payment_id: 'pay_Capture1',
      credit: 0, debit: 5000, amount: 5000, currency: 'USD' }),
    row(3, { on_hold: true, settled: false, settlement_id: null, settled_at: null })
  ])]);
  const evidence = await fixture.client.settlementReport(day);
  assert.deepEqual(evidence[0], {
    entryType: 'payment', entityId: 'pay_Capture1', currency: 'INR', amountMinor: '10000',
    creditMinor: '9700', debitMinor: '0', feeMinor: '300', taxMinor: '45', onHold: false,
    settled: true, createdAt: 1738380000, settledAt: 1738390000, settlementId: 'setl_Sandbox1',
    paymentId: null, orderId: 'order_Example'
  });
  assert.equal(evidence[2].currency, 'USD');
  assert.equal(evidence[2].paymentId, 'pay_Capture1');
  assert.equal(evidence[1].onHold, true);
  assert.ok(!JSON.stringify(evidence).includes('private'));

  const unstable = Array.from({ length: 1000 }, (_, index) => row(index));
  const last = page([row(1000)]);
  const stable = gateway([page(unstable), last, page([...unstable].reverse()), last]);
  assert.equal((await stable.client.settlementReport(day)).length, 1001);
  assert.deepEqual(stable.seen, [0, 1000, 0, 1000]);

  const moving = gateway([page(unstable), last, page(unstable), page([row(1000, { fee: 400 })])]);
  await assert.rejects(moving.client.settlementReport(day), /unstable_settlement_recon_report/);
  await assert.rejects(gateway([page(unstable), page([row(999)])]).client.settlementReport(day),
    /duplicate_settlement_recon_entry/);
  await assert.rejects(gateway([{ ...page([payment]), count: 2 }]).client.settlementReport(day),
    /incomplete_settlement_recon_report/);
  await assert.rejects(gateway([{ httpStatus: 403 }]).client.settlementReport(day),
    error => error.message === 'gateway_unavailable' && error.httpStatus === 403);
  for (const changes of [{ fee: 300.25 }, { tax: Number.MAX_SAFE_INTEGER + 1 }, { currency: 'inr' },
    { settled_at: null }, { created_at: 1738390001 }, { payment_id: 'sub_wrong' }, { amount: '10000' }]) {
    await assert.rejects(gateway([page([row(1, changes)])]).client.settlementReport(day),
      /invalid_settlement_recon_entry/);
  }
  const oversized = gateway(Array.from({ length: 11 }, (_, chunk) =>
    page(Array.from({ length: 1000 }, (_, index) => row(chunk * 1000 + index)))));
  await assert.rejects(oversized.client.settlementReport(day), /incomplete_settlement_recon_report/);
  console.log('PASS Razorpay Test Mode settlement transport, exact canonical evidence, pagination, redaction and safe failure');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
