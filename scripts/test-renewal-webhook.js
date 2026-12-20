const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const express = require('express');
const billing = require('../services/subscriptionBilling.service');
const renewal = require('../services/renewalMandate.service');
const { inspectSubscriptionMandates } = require('../services/billingFinancialEvidence.service');

let refreshed = 0;
const receipts = new Map();
let receiptWriteFails = false;
let reviewRequired = false;
let renewalChargeReviewRequired = false;
let refundReviewRequired = false;
let oldStatus = 'completed';
let oldWasCancelled = false;
let oldRemoteDeltaSeconds = 0;
let oldRefundedPaise = 0;
let oldInvoiceRecorded = true;
let currentMandate = 'sub_replacement';
let completeHistory = true;
let archivedInvoiceAmount = 500;
const archivedEnd = '2026-11-20T00:00:00Z';
const oldPeriodEnd = '2026-12-20T00:00:00Z';
const oldInvoice = {
  id: 'inv_old', subscription_id: 'sub_old', status: 'paid', amount: 99900, currency: 'INR',
  payment_id: 'pay_old', order_id: 'order_old', amount_paid: 99900,
  billing_start: Date.parse(archivedEnd)/1000, billing_end: Date.parse(oldPeriodEnd)/1000
};
const authorizationInvoice = (id, amount=500, suffix='auth') => ({
  id: 'inv_'+suffix, subscription_id: id, status: 'paid', amount, currency:'INR',
  payment_id:'pay_'+suffix, order_id:'order_'+suffix
});
const db = {
  from(table) {
    const filters = [];
    let updating = null;
    let closedOnly = false;
    return {
      async upsert(row, options) {
        assert.equal(table, 'billing_subscription_webhook_receipts');
        assert.deepEqual(options, { onConflict: 'body_sha256', ignoreDuplicates: true });
        assert.deepEqual(Object.keys(row).filter(key => !['provider_payment_id', 'provider_invoice_id'].includes(key)).sort(),
          ['body_sha256', 'event_type', 'provider_event_id', 'provider_subscription_id']);
        assert.match(row.body_sha256, /^[0-9a-f]{64}$/);
        if (receiptWriteFails) return { error: new Error('receipt storage failed') };
        if (!receipts.has(row.body_sha256)) receipts.set(row.body_sha256, row);
        return { error: null };
      },
      select() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      is() { return this; },
      not(field) { if(field==='closed_at')closedOnly=true; return this; },
      order() { return this; },
      limit() { return this; },
      update(patch) { updating = patch; return this; },
      maybeSingle() { return this; },
      single() { return this; },
      then(resolve) {
        const has = (key, value) => filters.some(([field, expected]) => field === key && expected === value);
        let data = null;
        if (table === 'billing_mandate_replacements' && has('provider_subscription_id', 'sub_replacement')) data = { id: 'replacement', subscription_id: 'local' };
        if (table === 'billing_mandate_replacements' && has('old_provider_subscription_id', 'sub_old')) data = {
          subscription_id: 'local', provider_plan_id:'plan_fixture',
          previous_cancelled_at:oldWasCancelled ? archivedEnd : null
        };
        if (table === 'billing_mandate_replacements' && has('provider_subscription_id', 'sub_closed') && closedOnly) {
          data = {subscription_id:'local',provider_plan_id:'plan_fixture',scheduled_start_at:archivedEnd};
        }
        if (table === 'billing_subscription_attempt_archive' && has('provider_subscription_id', 'sub_archived')) {
          data = {subscription_id:'local',trial_ends_at:archivedEnd};
        }
        if (table === 'billing_subscriptions' && has('id', 'local')) {
          if (updating?.review_required) reviewRequired = true;
          if (updating?.renewal_charge_review_required) renewalChargeReviewRequired = true;
          if (updating?.subscription_refund_review_required) refundReviewRequired = true;
          data = { id: 'local', brand_id: 'client', owner_user_id: 'owner', provider_subscription_id: currentMandate, provider_plan_id: 'plan_fixture', amount_paise:99900, currency:'INR', trial_ends_at:archivedEnd };
        }
        if (table === 'billing_subscription_payments') data = oldInvoiceRecorded && has('provider_subscription_id','sub_old') ? [{
          invoice_id:oldInvoice.id,payment_id:oldInvoice.payment_id,provider_subscription_id:'sub_old',
          amount_paise:oldInvoice.amount,period_start:archivedEnd,period_end:oldPeriodEnd
        }] : [];
        return Promise.resolve({ data, error: null }).then(resolve);
      },
    };
  },
};
const gateway = {
  get: async id => ['sub_archived','sub_closed'].includes(id)
    ? {id,status:'cancelled',plan_id:'plan_fixture',quantity:1,start_at:Date.parse(archivedEnd)/1000}
    : {id,status:oldStatus,plan_id:'plan_fixture',quantity:1,start_at:Date.parse(archivedEnd)/1000+oldRemoteDeltaSeconds},
  invoices: async id => ({
    items: ['sub_archived','sub_closed'].includes(id)
      ? [authorizationInvoice(id,archivedInvoiceAmount,'archived')]
      : [oldInvoice,authorizationInvoice(id)],
    complete: completeHistory
  }),
  payment: async id => {
    const invoice = id==='pay_old' ? oldInvoice
      : id==='pay_archived' ? authorizationInvoice('sub_archived',archivedInvoiceAmount,'archived')
      : authorizationInvoice('sub_old');
    return {id,invoice_id:invoice.id,order_id:invoice.order_id,amount:invoice.amount,currency:'INR',status:'captured',
      amount_refunded:id==='pay_old' ? oldRefundedPaise : 0};
  },
};
billing.dependencies = () => ({ db, gateway });
renewal.refreshProviderReplacement = async ({ subscriptionId, replacementId }) => {
  assert.equal(subscriptionId, 'local');
  assert.equal(replacementId, 'replacement');
  refreshed++;
  return { id: replacementId };
};

(async () => {
  process.env.NODE_ENV = 'test';
  process.env.BILLING_TEST_ENABLED = 'true';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'synthetic-renewal-webhook-secret';
  const app = express();
  app.use(express.json({ verify: (req, _res, body) => { req.rawBody = body; } }));
  app.use('/billing-webhook', require('../routes/billingWebhook.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/billing-webhook';
  const post = (id, signed, eventId, event = 'subscription.authenticated', payment) => {
    const payload = { subscription: { entity: { id } }, ...(payment ? { payment: { entity: payment } } : {}) };
    const body = JSON.stringify({ event, payload });
    const headers = { 'Content-Type': 'application/json' };
    if (eventId) headers['x-razorpay-event-id'] = eventId;
    if (signed) headers['x-razorpay-signature'] = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    return fetch(url, { method: 'POST', headers, body });
  };
  try {
    assert.equal((await post('sub_replacement', false)).status, 401);
    assert.equal(refreshed, 0);
    assert.equal(receipts.size, 0);
    assert.equal((await post('sub_replacement', true, 'event_original')).status, 200);
    assert.equal(refreshed, 1);
    assert.equal(receipts.size, 1);
    assert.equal([...receipts.values()][0].provider_event_id, 'event_original');
    assert.equal((await post('sub_replacement', true, 'event_header_changed')).status, 200);
    assert.equal(refreshed, 2);
    assert.equal(receipts.size, 1);
    assert.equal([...receipts.values()][0].provider_event_id, 'event_original');
    receiptWriteFails = true;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(receipts.size, 1);
    receiptWriteFails = false;
    assert.equal((await post('sub_old', true)).status, 200);
    assert.equal(reviewRequired, false);
    currentMandate = 'sub_secondrenewal';
    assert.equal((await post('sub_old', true)).status, 200);
    completeHistory = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired, false);
    completeHistory = true;
    oldInvoiceRecorded = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired, true, 'a late old-mandate charge must enter operator review');
    reviewRequired = false;
    oldStatus = 'cancelled';
    assert.equal((await post('sub_old', true)).status, 503,'provider cancellation must match the recorded predecessor');
    oldWasCancelled = true;
    oldInvoiceRecorded = true;
    oldRemoteDeltaSeconds = 1;
    assert.equal((await post('sub_old', true)).status, 503,'provider mandate start must match the old local anchor');
    oldRemoteDeltaSeconds = 0;
    assert.equal((await post('sub_old', true)).status, 200,'verified replay belongs to the cancelled predecessor');
    oldInvoiceRecorded = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(renewalChargeReviewRequired,true);
    assert.equal(reviewRequired,false,'a new charge on a cancelled predecessor must preserve verified paid access');
    oldInvoiceRecorded = true;
    oldRefundedPaise = 100;
    assert.equal((await post('sub_old', true)).status, 200);
    assert.equal(refundReviewRequired,true,'a matched partial refund enters dedicated review');
    assert.equal(reviewRequired,false,'a matched partial refund preserves verified paid access');
    oldRefundedPaise = oldInvoice.amount;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired,true,'a full refund retains the existing financial review behavior');

    reviewRequired = false;
    currentMandate = null;
    assert.equal((await post('sub_archived', true)).status, 200);
    assert.equal(reviewRequired, false);
    archivedInvoiceAmount = 99900;
    assert.equal((await post('sub_archived', true)).status, 503);
    assert.equal(reviewRequired, true, 'a recurring charge on an archived retry must enter review');
    reviewRequired = false;
    archivedInvoiceAmount = 500;
    assert.equal((await post('sub_closed', true)).status, 200);
    assert.equal(reviewRequired, false);
    archivedInvoiceAmount = 99900;
    assert.equal((await post('sub_closed', true)).status, 503);
    assert.equal(reviewRequired, true, 'a recurring charge on a closed replacement must enter review');
    assert.equal(refreshed, 2, 'closed mandates must not run renewal activation');
    console.log('PASS signed replacement and historical mandate webhook checks');

    process.env.NODE_ENV = 'staging';
    process.env.AI_TRIAL_METERING_ENABLED = 'true';
    Object.assign(process.env,{BILLING_TEST_PAID_UPGRADE_ENABLED:'false',
      SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture',
      RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'});
    const predecessor = {
      kind:'paid_upgrade_predecessor', provider_id:'sub_StarterQA', subscription_id:'local',
      plan_id:'plan_Starter', start_at:archivedEnd, ended_at:'2026-11-25T00:00:00Z',
      period_start:archivedEnd, period_end:oldPeriodEnd, source_payment_id:'pay_SourceQA',
      amount_paise:99900, currency:'INR'
    };
    const candidate = {
      kind:'paid_upgrade_closed_candidate', provider_id:'sub_CandidateQA', subscription_id:'local',
      quote_id:'quote-fixture', plan_id:'plan_Growth', amount_paise:319900, currency:'INR',
      start_at:oldPeriodEnd, created_at:'2026-11-24T00:00:00Z', expires_at:'2026-11-24T00:10:00Z'
    };
    const current = {
      id:'local',provider_subscription_id:'sub_StandardQA',provider_plan_id:'plan_Standard',
      amount_paise:249900,currency:'INR',provider_start_at:oldPeriodEnd
    };
    const source = {...oldInvoice,id:'inv_SourceQA',subscription_id:predecessor.provider_id,
      payment_id:predecessor.source_payment_id,order_id:'order_SourceQA',amount_due:0};
    const late = {...source,id:'inv_LateQA',payment_id:'pay_LateQA',order_id:'order_LateQA',
      billing_start:source.billing_end,billing_end:Date.parse('2027-01-20T00:00:00Z')/1000};
    const nominal = {...authorizationInvoice(candidate.provider_id,500,'NominalQA'),amount_paid:500,amount_due:0};
    const oldLedger = [{invoice_id:source.id,payment_id:source.payment_id,provider_subscription_id:predecessor.provider_id,
      amount_paise:source.amount,period_start:archivedEnd,period_end:oldPeriodEnd}];
    const toSeconds = date => Date.parse(date)/1000;
    const oldRemote = {
      id:predecessor.provider_id,plan_id:predecessor.plan_id,status:'cancelled',quantity:1,charge_at:null,
      paid_count:1,start_at:toSeconds(archivedEnd),ended_at:toSeconds(predecessor.ended_at),
      current_start:source.billing_start,current_end:source.billing_end
    };
    const candidateRemote = {
      id:candidate.provider_id,plan_id:candidate.plan_id,status:'expired',quantity:1,charge_at:null,paid_count:0,
      start_at:toSeconds(candidate.start_at),created_at:toSeconds(candidate.created_at),expire_by:toSeconds(candidate.expires_at),
      current_start:null,current_end:null,notes:{teviq_upgrade_quote_id:candidate.quote_id,teviq_subscription_id:'local'}
    };
    const snapshots = new Map([[oldRemote.id,oldRemote],[candidateRemote.id,candidateRemote],
      [current.provider_subscription_id,{id:current.provider_subscription_id,plan_id:current.provider_plan_id,
        status:'authenticated',quantity:1,start_at:toSeconds(oldPeriodEnd)}]]);
    const invoicesByMandate = new Map([[oldRemote.id,[source]],[candidateRemote.id,[nominal]]]);
    const patches = [];
    const stageDb = {
      rpc: async (name,args) => {
        assert.equal(name,'list_paid_upgrade_mandates');
        return {data:[predecessor,candidate].filter(row =>
          args.p_provider ? args.p_provider===row.provider_id : args.p_subscription===row.subscription_id)};
      },
      from(table) {
        if (table==='billing_subscription_webhook_receipts') return db.from(table);
        const filters = {};
        let patch;
        return {
          select(){return this;}, eq(key,value){filters[key]=value;return this;}, order(){return this;},
          single(){return this;},maybeSingle(){return this;},limit(){return this;},in(){return this;},
          update(changes){patch=changes;return this;},
          then(resolve) {
            let data = [];
            if(table==='billing_subscriptions'){
              if (patch) { assert.equal(filters.id,'local'); patches.push(patch); }
              data=filters.id==='local' ? current : null;
            }
            if(table==='billing_subscription_payments'){
              assert.equal(filters.subscription_id,'local');
              data=filters.provider_subscription_id ? oldLedger.filter(row=>row.provider_subscription_id===filters.provider_subscription_id) : oldLedger;
            }
            if(table==='billing_unposted_subscription_refunds'){
              assert.equal(filters.subscription_id,'local');
              data=[{provider_refund_id:'rfnd_LateQA',provider_subscription_id:oldRemote.id,invoice_id:late.id,
                payment_id:late.payment_id,amount_paise:75,currency:'INR',recorded_at:oldPeriodEnd}];
            }
            return Promise.resolve({data}).then(resolve);
          }
        };
      }
    };
    let refunded=0;
    const stageGateway = {
      get: async id => snapshots.get(id),
      invoices: async id => ({items:invoicesByMandate.get(id)||[],complete:true}),
      payment: async id => {
        const invoice=[source,late,nominal].find(row=>row.payment_id===id);
        return {id,invoice_id:invoice.id,order_id:invoice.order_id,amount:invoice.amount,currency:'INR',status:'captured',
          amount_refunded:id===source.payment_id ? refunded : id===late.payment_id ? 75 : 0};
      }
    };
    billing.dependencies=()=>({db:stageDb,gateway:stageGateway});
    assert.equal((await post(oldRemote.id,false)).status,401);
    assert.equal((await post(oldRemote.id,true,'old-event')).status,200);
    assert.equal((await post(candidateRemote.id,true,'closed-event')).status,200);
    assert.deepEqual(patches,[]);
    oldRemote.plan_id=current.provider_plan_id;
    assert.equal((await post(oldRemote.id,true)).status,503);
    oldRemote.plan_id=predecessor.plan_id;
    refunded=100;
    invoicesByMandate.get(oldRemote.id).push(late);
    oldRemote.current_start=late.billing_start;
    oldRemote.current_end=late.billing_end;
    const beforeLate=receipts.size;
    const captured = { entity:'payment', status:'captured', id:late.payment_id, invoice_id:late.id,
      email:'ignored@example.invalid', card:{last4:'0000'} };
    assert.equal((await post(oldRemote.id,false,'unsigned-charge','subscription.charged',captured)).status,401);
    for (const eventId of ['first-late','replay-late']) {
      assert.equal((await post(oldRemote.id,true,eventId,'subscription.charged',captured)).status,200);
    }
    assert.equal(receipts.size,beforeLate+1,'the signed body is the replay key');
    const receipt = [...receipts.values()].find(row=>row.provider_event_id==='first-late');
    assert.deepEqual(Object.keys(receipt).sort(), ['body_sha256','event_type','provider_event_id',
      'provider_invoice_id','provider_payment_id','provider_subscription_id']);
    assert.equal(receipt.provider_subscription_id,oldRemote.id);
    assert.equal(receipt.provider_payment_id,late.payment_id);
    assert.equal(receipt.provider_invoice_id,late.id);
    assert.deepEqual(patches,Array(2).fill({renewal_charge_review_required:true,subscription_refund_review_required:true}));
    for (const [id,event,payment] of [
      ['other-event','subscription.authenticated',captured],
      ['missing-invoice','subscription.charged',{...captured,invoice_id:null}],
      ['invalid-payment','subscription.charged',{...captured,id:'invalid'}],
      ['uncaptured','subscription.charged',{...captured,status:'authorized'}]
    ]) {
      assert.equal((await post(oldRemote.id,true,id,event,payment)).status,200);
      const unlinked = [...receipts.values()].find(row=>row.provider_event_id===id);
      assert.ok(unlinked && !Object.hasOwn(unlinked,'provider_payment_id') && !Object.hasOwn(unlinked,'provider_invoice_id'));
    }
    const report=await inspectSubscriptionMandates({subscription:current,gateway:stageGateway,db:stageDb,result:billing.result});
    const oldReport=report.mandates.find(row=>row.kind==='paid_upgrade_predecessor');
    assert.equal(report.mandates[0].subscriptionId,current.provider_subscription_id);
    assert.equal(oldReport.chargeReviewRequired,true);
    assert.equal(oldReport.refundReviewRequired,true);
    assert.deepEqual(oldReport.paidInvoices.map(row=>[row.paymentId,row.ledgerStatus]),
      [[source.payment_id,'matches'],[late.payment_id,'not_recorded']]);
    assert.equal(oldReport.paidInvoices[1].unpostedRefundAudit.status,'matches');
    assert.equal(oldReport.paidInvoices[1].unpostedRefundAudit.recordedPaise,75);
    assert.equal(report.mandates.find(row=>row.kind==='paid_upgrade_closed_candidate').chargeReviewRequired,false);
    assert.equal(refreshed,2,'retired and closed mandates never invoke entitlement reconciliation');
    console.log('PASS signed paid upgrade mandate history, old price, late debit, partial refund, and operator evidence');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
