const assert = require('node:assert/strict');
const { createBillingGateway } = require('../services/billingGateway.service');
(async () => {
  assert.throws(() => createBillingGateway({ keyId: 'rzp_live_placeholder', keySecret: 'test' }));
  const quoteId = 'a49c516f-f5ad-4126-8649-63f883716a01';
  const regionalGateway = createBillingGateway({keyId:'rzp_test_fixture',keySecret:'fixture',fetchImpl:async (url,options)=>{
    assert.equal(url,'https://api.razorpay.com/v1/orders');
    assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body),{
      receipt:quoteId,currency:'USD',amount:500,partial_payment:false,
      notes:{teviq_workspace_id:'qa-regional',teviq_credit_price_version:'credit-recharge-usd-v1'}
    });
    return {ok:true,json:async()=>({id:'order_RegionalFixture'})};
  }});
  const regional = {workspaceId:'qa-regional',quoteId,currency:'USD',totalMinor:500,priceVersion:'credit-recharge-usd-v1'};
  assert.throws(()=>regionalGateway.createRegionalPrepaidOrder({...regional,totalMinor:0}),/invalid_regional_prepaid_order/);
  assert.deepEqual(await regionalGateway.createRegionalPrepaidOrder(regional),{id:'order_RegionalFixture'});
  const order = { provider_order_id: 'order_test', amount_paise: 99900, currency: 'INR' };
  let payment = { id: 'pay_test', order_id: 'order_test', amount: 99900, currency: 'INR', status: 'authorized', amount_refunded: 0 };
  let activated = 0;
  const gateway = createBillingGateway({ keyId: 'rzp_test_fixture', keySecret: 'fixture', fetchImpl: async () => ({ ok: true, json: async () => ({ items: [payment] }) }) });
  const activate = async () => { activated++; return 'activated'; };
  assert.equal((await gateway.reconcile(order, activate)).status, 'pending');
  assert.equal(activated, 0);
  payment.status = 'captured';
  assert.equal((await gateway.reconcile(order, activate)).status, 'activated');
  payment.amount = 1;
  await assert.rejects(gateway.reconcile(order, activate));
  payment.amount = 99900; payment.amount_refunded = 1;
  await assert.rejects(gateway.reconcile(order, activate));
  assert.equal(activated, 1);
  const refund = index => ({id:`rfnd_Test${index}`, payment_id:'pay_test', status:'processed', currency:'INR', amount:100});
  const first = Array.from({length:100}, (_, index) => refund(index));
  const pages = [first, [refund(100)]];
  const seen = [];
  const refundGateway = createBillingGateway({keyId:'rzp_test_fixture', keySecret:'fixture', fetchImpl:async (url, options) => {
    const request = new URL(url);
    assert.equal(request.origin,'https://api.razorpay.com');
    assert.equal(request.pathname,'/v1/payments/pay_test/refunds');
    assert.equal(request.searchParams.get('count'),'100');
    assert.equal(options.method,'GET');
    const index = Number(request.searchParams.get('skip')) / 100;
    seen.push(index);
    const items = pages[index];
    return {ok:true,json:async()=>({entity:'collection',count:items.length,items})};
  }});
  assert.deepEqual(await refundGateway.refundsForPayment('pay_test'),[...first,refund(100)]);
  assert.deepEqual(seen,[0,1]);
  pages[1]=[refund(0)];
  await assert.rejects(refundGateway.refundsForPayment('pay_test'),/incomplete_refund_evidence/);
  pages[1]=[{...refund(100),payment_id:'pay_Another'}];
  await assert.rejects(refundGateway.refundsForPayment('pay_test'),/incomplete_refund_evidence/);
  await assert.rejects(refundGateway.refundsForPayment('pay_test/foreign'),/invalid_payment_id/);
  console.log('PASS gateway captured payment checks, scoped refund pagination and live-key rejection');
})().catch(error => { console.error(error); process.exitCode = 1; });
