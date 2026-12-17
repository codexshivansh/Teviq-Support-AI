const assert = require('node:assert/strict');
const express = require('express');
const { createHmac } = require('node:crypto');
const registration = require('../services/walletAutoTopupRegistration.service');
const { createBillingGateway } = require('../services/billingGateway.service');

const now = Math.floor(Date.now()/1000) - 2;
const iso = seconds => new Date(seconds * 1000).toISOString();
const owner = { brandId: 'wallet-qa', userId: 'qa-owner', consentId: 'a82b0000-0000-4000-8000-000000000001' };
const request = {
  ...owner, netPaise: 50000, thresholdPaise: 10000, cycleCapPaise: 118000,
  name: 'QA fixture', contact: '9000090000', email: 'sandbox@example.com',
  consentVersion: 'wallet-auto-topup-v1', taxPolicyVersion: 'qa-v1', expectedTaxBps: 1800,
  expectedTotalPaise: 59000, registrationAmountPaise: 100
};
const customerId = 'cust_RegistrationQA';
const invoiceId = 'inv_RegistrationQA';
const orderId = 'order_RegistrationQA';
const paymentId = 'pay_RegistrationQA';
const tokenId = 'token_Registration$QA';
const receipt = 'wr_' + owner.consentId.replaceAll('-', '');
const expiry = now + 90*86400;
const testEnv = {
  NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'true',
  WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: owner.brandId,
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture',
  RAZORPAY_WEBHOOK_SECRET: 'wallet-registration-fixture-secret',
  WALLET_RECHARGE_TAX_BPS: '1800', WALLET_RECHARGE_TAX_POLICY_VERSION: 'qa-v1'
};
assert.equal(registration.enabled(owner.brandId,testEnv),true);
assert.equal(registration.enabled('somewhere-else',testEnv),false);
assert.equal(registration.enabled(owner.brandId,{...testEnv,NODE_ENV:'production'}),false);
assert.equal(registration.enabled(owner.brandId,{...testEnv,WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED:'false'}),false);
Object.assign(process.env,testEnv);

function fixture() {
  const state = {
    consent: null, registration: null, currentlyOwned: true, createCalls: [], verified: [], invoiceReads: 0, orderReads: 0, cancelCalls: 0, closed: [],
    pendingDebit: null, lastRecharge: null, lastUncreditedRefund: null, revokeCalls: 0, setupBlock: null, tokenReads: 0,
    invoice: {
      id: invoiceId, order_id: orderId, customer_id: customerId, type: 'link', receipt, currency: 'INR', amount: 100,
      expire_by: now+3600, status: 'issued', payment_id: null, amount_paid: 0, amount_due: 100,
      short_url: 'https://rzp.io/rzp/TeviqQA'
    },
    order: { id: orderId, receipt, amount: 100, currency: 'INR', status: 'created', attempts: 0, amount_paid: 0, amount_due: 100, token: {
      method: 'upi', max_amount: 59000, frequency: 'as_presented', expire_at: expiry
    } },
    payment: { id: paymentId, invoice_id: invoiceId, order_id: orderId, customer_id: null,
      method: 'upi', amount: 100, currency: 'INR', status: 'captured', captured: true, amount_refunded: 0, token_id: tokenId },
    tokens: [{ id: tokenId, method: 'upi', recurring: true, recurring_details: { status: 'confirmed' }, created_at: now, expired_at: expiry }]
  };
  const db = {
    from(table) {
      const filters = {};
      let distinctFromNull;
      return {
        select() { return this; },
        eq(key, value) { filters[key] = value; return this; },
        order() { return this; },
        is() { return this; },
        not(column) {
          distinctFromNull ||= column;
          return this;
        },
        limit() { return this; },
        async maybeSingle() {
          const row = {
            ai_wallet_auto_topup_consents: filters.id && filters.id === state.blockingConsent?.id ? state.blockingConsent : state.consent,
            ai_wallet_auto_topup_registrations: state.registration,
            ai_wallet_auto_topup_reservations: distinctFromNull === 'uncredited_refund_payment_id'
              ? state.lastUncreditedRefund : distinctFromNull === 'completed_at' ? state.lastRecharge : state.pendingDebit,
            billing_subscriptions: state.currentlyOwned ? {
              id: 'paid-subscription', brand_id: owner.brandId, owner_user_id: owner.userId, currency:'INR', paid_until:iso(now+3600)
            } : null
          }[table];
          return { data: row && Object.entries(filters).every(([key,value]) => row[key] === value) ? row : null };
        }
      };
    },
    async rpc(name, args) {
      assert.equal(args.p_brand,owner.brandId);
      assert.equal(args.p_owner,owner.userId);
      if (name === 'wallet_auto_topup_setup_block') {
        assert.equal(args.p_excluding,null);
        return { data: state.setupBlock };
      }
      if (name === 'wallet_auto_topup_pending_mandate_revocation') {
        assert.equal(args.p_excluding,null);
        return { data: state.blockingConsent?.id ?? null };
      }
      assert.equal(args.p_id,owner.consentId);
      if (name === 'claim_wallet_auto_topup_registration') {
        assert.equal(args.p_total,59000);
        assert.equal(args.p_cycle_cap,118000);
        if (state.setupBlock) return { data: state.setupBlock };
        if (state.registration) return { data: 'already_claimed' };
        state.consent = { id: owner.consentId, brand_id: owner.brandId, owner_user_id: owner.userId,
          subscription_id:'paid-subscription', total_paise: 59000, net_paise:50000, tax_paise:9000,
          threshold_paise:10000, cycle_cap_paise:118000, currency: 'INR', disabled_at: null, provider_expires_at: null };
        state.registration = { consent_id: owner.consentId, created_at: iso(now), checkout_expires_at: iso(now+3600),
          mandate_expires_at: iso(expiry), provider_invoice_id: null, provider_order_id: null, provider_customer_id: null };
        return { data: 'claimed' };
      }
      if (name === 'bind_wallet_auto_topup_registration_link') {
        assert.equal(args.p_max_amount,59000);
        Object.assign(state.registration,{provider_invoice_id:args.p_invoice,provider_order_id:args.p_order,provider_customer_id:args.p_customer});
        return { data: 'bound' };
      }
      if (name === 'disable_wallet_auto_topup') {
        state.consent.disabled_at = iso(now+1);
        return { data: 'disabled' };
      }
      if (name === 'record_wallet_auto_topup_registration_cancellation') {
        assert.equal(args.p_invoice,invoiceId);
        assert.equal(args.p_order,orderId);
        assert.equal(args.p_customer,customerId);
        assert.equal(args.p_cancelled_at,iso(now+1));
        state.registration.provider_cancelled_at = args.p_cancelled_at;
        state.closed.push(args);
        return { data: 'closed' };
      }
      if (name === 'reconcile_wallet_mandate_revocation') {
        assert.equal(args.p_token, tokenId);
        assert.equal(args.p_customer, customerId);
        assert.ok(state.consent.verified_at);
        if (args.p_provider_cancelled) {
          state.consent.disabled_at ||= iso(now + 2);
          state.consent.provider_revoked_at = iso(now + 2);
          return { data: 'confirmed' };
        }
        assert.ok(state.consent.disabled_at);
        if (state.consent.provider_revocation_requested_at) return { data: 'pending' };
        state.consent.provider_revocation_requested_at = iso(now + 1);
        return { data: 'claimed' };
      }
      assert.equal(name,'bind_verified_wallet_auto_topup_authorization');
      state.verified.push(args);
      Object.assign(state.consent, { verified_at: iso(now + 1), provider_customer_id: args.p_customer,
        provider_token_id: args.p_token, provider_expires_at: args.p_expires_at });
      return { data: 'verified' };
    }
  };
  const gateway = {
    async createRegistrationLink(body) {
      state.createCalls.push(body);
      return { ...state.invoice };
    },
    async invoice(id) { assert.equal(id,invoiceId); state.invoiceReads++; return { ...state.invoice }; },
    async order(id) { assert.equal(id,orderId); state.orderReads++; return { ...state.order }; },
    async cancelWalletRegistrationInvoice(id) {
      assert.equal(id,invoiceId);
      state.cancelCalls++;
      Object.assign(state.invoice,{status:'cancelled',cancelled_at:now+1});
    },
    async payment(id) { assert.equal(id,paymentId); return state.payment; },
    async customerTokens(id) { assert.equal(id,customerId); state.tokenReads++; return state.tokens; },
    async cancelWalletMandate(customer, token) {
      assert.equal(customer, customerId);
      assert.equal(token, tokenId);
      assert.ok(state.consent.disabled_at);
      state.revokeCalls++;
      state.tokens[0].recurring_details.status = 'cancellation_initiated';
      return { status: 'cancelled' }; // The response alone isn't confirmation.
    }
  };
  return { state, db, gateway };
}

async function verifyRegistration() {
  const deps = fixture();
  await assert.rejects(registration.create({...request,expectedTotalPaise:1},deps),/quote_changed/);
  await assert.rejects(registration.create({...request,cycleCapPaise:50000},deps),/cap_below_recharge/);
  await assert.rejects(registration.create({...request,contact:'invalid'},deps),/input_invalid/);
  assert.equal(deps.state.createCalls.length,0);
  const link = await registration.create(request,deps);
  assert.equal(link.status,'awaiting_authorization');
  assert.equal(link.checkoutUrl,'https://rzp.io/rzp/TeviqQA');
  assert.equal(deps.state.invoiceReads,1);
  assert.equal(deps.state.orderReads,1);
  assert.deepEqual(await registration.current(owner,deps),{
    canRegister:true,consent:{consentId:owner.consentId,status:'awaiting_authorization',thresholdPaise:10000,
      netPaise:50000,taxPaise:9000,totalPaise:59000,cycleCapPaise:118000,checkoutExpiresAt:iso(now+3600),
      verifiedExpiresAt:null},pendingDebit:null,lastRecharge:null
  });
  deps.state.lastUncreditedRefund = {
    brand_id: owner.brandId, total_paise: '59000', released_at: iso(now),
    uncredited_refund_payment_id: 'pay_private_fixture'
  };
  const refunded = await registration.current(owner,deps);
  assert.deepEqual(refunded.lastUncreditedRefund,{totalPaise:59000,confirmedAt:iso(now)});
  assert.equal(refunded.pendingDebit,null);
  assert.equal(refunded.lastRecharge,null);
  deps.state.lastRecharge = { brand_id: owner.brandId, total_paise: 59000, net_paise: 50000, completed_at: iso(now+1) };
  assert.equal((await registration.current(owner,deps)).lastUncreditedRefund,undefined);

  assert.deepEqual(deps.state.createCalls[0],{
    customer:{name:request.name,email:request.email,contact:request.contact},
    type:'link',amount:100,currency:'INR',description:'Teviq prepaid wallet Auto Top-up',receipt,expire_by:now+3600,
    subscription_registration:{ method:'upi',max_amount:59000,frequency:'as_presented',expire_at:expiry },
    email_notify:false,sms_notify:false
  });
  assert.deepEqual(await registration.create(request,deps),link);
  assert.equal(deps.state.createCalls.length,1);
  await assert.rejects(registration.refresh({...owner,userId:'other'},deps),/not_found/);
  await assert.rejects(registration.current({...owner,userId:'other'},deps),/not_found/);
  deps.state.currentlyOwned = false;
  await assert.rejects(registration.refresh(owner,deps),/not_found/);
  deps.state.currentlyOwned = true;
  deps.state.invoice.short_url = 'https://rzp.io.evil.example/rzp/TeviqQA';
  await assert.rejects(registration.refresh(owner,deps),/provider_evidence_mismatch/);
  Object.assign(deps.state.invoice,{status:'paid',amount_paid:100,amount_due:0,paid_at:now+1,payment_id:paymentId});
  assert.equal((await registration.refresh(owner,deps)).status,'authorization_pending');
  Object.assign(deps.state.order,{status:'paid',amount_paid:100,amount_due:0});
  deps.state.order.token.frequency = 'monthly';
  await assert.rejects(registration.refresh(owner,deps),/provider_evidence_mismatch/);
  deps.state.order.token.frequency = 'as_presented';
  deps.state.payment.customer_id = 'cust_NotBound';
  await assert.rejects(registration.refresh(owner,deps),/provider_evidence_mismatch/);
  deps.state.payment.customer_id = null;
  delete deps.state.payment.token_id;
  await assert.rejects(registration.refresh(owner,deps),/provider_evidence_mismatch/);
  deps.state.payment.token_id = tokenId;
  deps.state.tokens[0].recurring_details.status = 'initiated';
  assert.equal((await registration.refresh(owner,deps)).status,'authorization_pending');
  deps.state.tokens[0].recurring_details.status = 'paused';
  assert.equal((await registration.refresh(owner,deps)).status,'paused');
  deps.state.tokens[0].recurring_details.status = 'confirmed';
  assert.deepEqual(deps.state.verified,[]);
  const result = await registration.refresh(owner,deps);
  assert.equal(result.status,'authorized');
  assert.equal(result.verifiedExpiresAt,iso(expiry));
  assert.equal(result.checkoutUrl,undefined);
  assert.deepEqual(deps.state.verified,[{
    p_id:owner.consentId,p_brand:owner.brandId,p_owner:owner.userId,p_currency:'INR',
    p_customer:customerId,p_token:tokenId,p_registration_payment:paymentId,p_max_debit:59000,
    p_authorized_at:iso(now+1),p_expires_at:iso(expiry)
  }]);
  assert.equal((await registration.disable(owner,deps)).mandateCancellation, 'pending');
  const refreshing = await Promise.all(Array.from({length: 4}, () => registration.refresh(owner,deps)));
  assert.ok(refreshing.every(row => row.status === 'disabled' && row.mandateCancellation === 'pending'));
  assert.equal(deps.state.revokeCalls, 1);
  assert.equal(deps.state.consent.provider_revoked_at, undefined);
  deps.state.tokens[0].recurring_details.status = 'cancelled';
  assert.equal((await registration.refresh(owner,deps)).mandateCancellation, 'confirmed');
  assert.equal((await registration.current(owner,deps)).consent.mandateCancellation, 'confirmed');
  deps.gateway.customerTokens = async () => { throw new Error('unexpected_provider_read'); };
  assert.equal((await registration.refresh(owner,deps)).mandateCancellation, 'confirmed');
  assert.equal(deps.state.revokeCalls, 1);

  const timedOut = fixture();
  timedOut.gateway.createRegistrationLink = async body => {
    timedOut.state.createCalls.push(body);
    throw Error('provider_timeout');
  };
  await assert.rejects(registration.create(request,timedOut),/provider_timeout/);
  assert.equal((await registration.create(request,timedOut)).status,'creation_unconfirmed');
  assert.equal(timedOut.state.createCalls.length,1);
}

async function verifyDisable() {
  const pending = fixture();
  await registration.create(request,pending);
  const nominal = pending.gateway.cancelWalletRegistrationInvoice;
  pending.gateway.cancelWalletRegistrationInvoice = async id => {
    await nominal(id);
    throw Error('lost-provider-response');
  };
  const result = await registration.disable(owner,pending);
  assert.equal(result.status,'disabled');
  assert.equal(result.registrationCheckout,'closed');
  assert.equal(pending.state.cancelCalls,1);
  assert.equal(pending.state.closed.length,1);
  assert.equal((await registration.refresh(owner,pending)).checkoutUrl,undefined);
  assert.equal(pending.state.cancelCalls,1);

  for (const [mutate,expectedCancel] of [
    [f => { f.state.invoice.amount_paid=100; f.state.invoice.payment_id=paymentId; f.state.invoice.status='paid'; },0],
    [f => { f.state.order.attempts=1; },0],
    [f => { f.state.invoice.receipt='foreign'; },0],
    [f => { f.gateway.cancelWalletRegistrationInvoice=async ()=>{f.state.cancelCalls++; return {status:'cancelled'};}; },1]
  ]) {
    const f=fixture();
    await registration.create(request,f);
    mutate(f);
    const result=await registration.disable(owner,f);
    assert.equal(result.registrationCheckout,'unconfirmed');
    assert.equal(f.state.cancelCalls,expectedCancel);
    assert.equal(f.state.closed.length,0);
    assert.equal(result.checkoutUrl,undefined);
  }
  const late=fixture();
  const createLink=late.gateway.createRegistrationLink;
  late.gateway.createRegistrationLink=async body=>{
    const created=await createLink(body);
    late.state.consent.disabled_at=iso(now+1);
    return created;
  };
  const aborted = await registration.create(request,late);
  assert.equal(aborted.status,'disabled');
  assert.equal(aborted.registrationCheckout,'closed');
  assert.equal(aborted.checkoutUrl,undefined);
  assert.equal(late.state.cancelCalls,1);
}

async function verifyGateway() {
  const calls = [];
  const gateway = createBillingGateway({keyId:'rzp_test_fixture',keySecret:'fixture',fetchImpl:async(url,options)=>{
    const path = new URL(url).pathname;
    calls.push([path,options.method]);
    return Response.json(path.endsWith('/tokens') ? {count:1,items:[{id:tokenId}]} : {});
  }});
  await gateway.createRegistrationLink({type:'link'});
  await gateway.invoice(invoiceId);
  await gateway.cancelWalletRegistrationInvoice(invoiceId);
  assert.deepEqual(await gateway.customerTokens(customerId),[{id:tokenId}]);
  await gateway.cancelWalletMandate(customerId, tokenId);
  assert.deepEqual(calls,[['/v1/subscription_registration/auth_links','POST'],['/v1/invoices/'+invoiceId,'GET'],
    ['/v1/invoices/'+invoiceId+'/cancel','POST'],['/v1/customers/'+customerId+'/tokens','GET'],
    ['/v1/customers/'+customerId+'/tokens/'+encodeURIComponent(tokenId)+'/cancel','PUT']]);
  assert.throws(() => gateway.cancelWalletMandate(customerId, 'token_x/cancel'), /invalid_wallet_mandate_identity/);
  assert.throws(()=>createBillingGateway({keyId:'rzp_live_fixture',keySecret:'fixture'}),/billing_test_credentials_required/);
}

async function verifyUnopenedCheckoutStatus() {
  const deps = fixture();
  await registration.create(request, deps);
  deps.state.consent.disabled_at = iso(now + 1);
  assert.equal((await registration.current(owner, deps)).consent.registrationCheckout, undefined);

  deps.state.registration.checkout_kind = 'standard_checkout';
  assert.equal((await registration.current(owner, deps)).consent.registrationCheckout, 'closed');

  deps.state.registration.checkout_opened_at = iso(now);
  deps.state.setupBlock = 'earlier_standard_checkout_unresolved';
  const opened = await registration.current(owner, deps);
  assert.equal(opened.consent.registrationCheckout, 'unconfirmed');
  assert.equal(opened.canRegister, false);
  assert.equal(opened.setupBlock, 'earlier_standard_checkout_unresolved');

  deps.state.registration.checkout_opened_at = null;
  deps.state.registration.late_payment_id = paymentId;
  const late = (await registration.current(owner, deps)).consent;
  assert.equal(late.status, 'late_revocation_pending');
  assert.equal(late.registrationCheckout, undefined);
  deps.state.registration.late_token_closed_at = iso(now + 2);
  deps.state.setupBlock = null;
  const closed = await registration.current(owner, deps);
  assert.equal(closed.canRegister, true);
  assert.equal(closed.consent.registrationCheckout, 'closed');
}

async function verifyPriorMandateFence() {
  const deps = fixture();
  await registration.create(request,deps);
  Object.assign(deps.state.consent,{
    verified_at:iso(now),disabled_at:iso(now+1),provider_revoked_at:iso(now+1),provider_expires_at:iso(expiry)
  });
  deps.state.blockingConsent = {
    ...deps.state.consent,id:'a82b0000-0000-4000-8000-000000000002',provider_revoked_at:null
  };
  deps.state.setupBlock='earlier_mandate_revocation_unconfirmed';
  const status=await registration.current(owner,deps);
  assert.equal(status.canRegister,false);
  assert.equal(status.setupBlock,'earlier_mandate_revocation_unconfirmed');
  assert.equal(status.consent.consentId,deps.state.blockingConsent.id);
  assert.equal(status.consent.mandateCancellation,'unconfirmed');
  await assert.rejects(registration.create(request,deps),/earlier_mandate_revocation_unconfirmed/);
  assert.equal(deps.state.createCalls.length,1);

  deps.state.blockingConsent.owner_user_id='previous-owner';
  const scoped=await registration.current(owner,deps);
  assert.equal(scoped.canRegister,false);
  assert.equal(scoped.consent.consentId,owner.consentId);
}

async function verifyRoutes() {
  const ownerRoutes = require('../middleware/brandAccess.middleware');
  ownerRoutes.requireBrandAccess = (req,res,next) => req.auth.userId === owner.userId ? next() : res.sendStatus(403);
  const create = registration.create;
  const { current, refresh, openStandardCheckout, disable } = registration;
  const deps = fixture();
  registration.create = input => create(input,deps);
  registration.current = input => current(input,deps);
  registration.refresh = input => refresh(input,deps);
  registration.openStandardCheckout = input => openStandardCheckout(input,deps);
  registration.disable = input => disable(input,deps);
  const app = express();
  app.use(express.json(), (req,res,next) => {
    req.auth = { userId:req.get('x-fixture-actor'), sessionType:req.get('x-fixture-demo') ? 'demo' : 'clerk' };
    next();
  }, require('../routes/walletAutoTopupRegistration.routes'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0,'127.0.0.1',()=>resolve(listener));
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const submit = (brand, user, demo) => fetch(base + brand + '/registrations', {
    method:'POST',headers:{'content-type':'application/json',...(user && {'x-fixture-actor':user}),
      ...(demo && {'x-fixture-demo':'yes'})},
    body:JSON.stringify({...request,userId:'body-spoof',brandId:'body-spoof'})
  });
  try {
    assert.equal((await submit(owner.brandId)).status,403);
    assert.equal((await submit(owner.brandId,owner.userId,true)).status,403);
    assert.equal((await submit(owner.brandId,'unauthorized')).status,403);
    assert.equal((await submit('wrong-brand',owner.userId)).status,503);
    const created = await submit(owner.brandId,owner.userId);
    assert.equal(created.status,200);
    assert.equal(created.headers.get('cache-control'),'no-store');
    assert.equal((await created.json()).status,'awaiting_authorization');
    assert.equal(deps.state.createCalls.length,1);
    const refreshPath = base + owner.brandId + '/registrations/' + owner.consentId + '/refresh';
    assert.equal((await fetch(refreshPath,{headers:{'x-fixture-actor':owner.userId}})).status,404);
    const headers = {'x-fixture-actor':owner.userId};
    const post = { method:'POST', headers };
    assert.equal((await fetch(refreshPath,post)).status,200);
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED = 'false';
    const snapshot = await fetch(base + owner.brandId + '/current',{headers});
    assert.equal(snapshot.status,200);
    const status = await snapshot.json();
    assert.equal(status.canRegister,false);
    assert.equal(status.enrollmentPaused,true);
    assert.equal(status.consent.status,'awaiting_authorization');
    assert.equal((await fetch(base + owner.brandId + '/quote?netPaise=50000',{headers})).status,503);
    assert.equal((await submit(owner.brandId,owner.userId)).status,503);
    const registrationPath = base + owner.brandId + '/registrations/' + owner.consentId;
    assert.equal((await fetch(registrationPath + '/checkout',post)).status,503);
    const paused = await fetch(refreshPath,post);
    assert.equal(paused.status,200);
    const pausedStatus = await paused.json();
    assert.equal(pausedStatus.checkoutPaused,true);
    assert.equal(pausedStatus.checkoutUrl,undefined);
    const disabled = await fetch(registrationPath + '/disable',post);
    assert.equal(disabled.status,200);
    assert.equal((await disabled.json()).status,'disabled');
    assert.equal(deps.state.createCalls.length,1);
  } finally {
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED = testEnv.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED;
    Object.assign(registration,{create,current,refresh,openStandardCheckout,disable});
    await new Promise(resolve=>server.close(resolve));
  }
}

async function verifyProviderCancellation() {
  async function verifiedFixture() {
    const deps = fixture();
    await registration.create(request, deps);
    Object.assign(deps.state.consent, {
      verified_at: iso(now + 1), provider_customer_id: customerId, provider_token_id: tokenId, provider_expires_at: iso(expiry)
    });
    return deps;
  }
  const ownerRefresh = await verifiedFixture();
  ownerRefresh.state.registration.checkout_kind = 'standard_checkout';
  ownerRefresh.state.tokens[0].recurring_details.status = 'cancelled';
  const status = await registration.refresh(owner, ownerRefresh);
  assert.equal(status.status,'disabled');
  assert.equal(status.mandateCancellation,'confirmed');
  assert.equal(ownerRefresh.state.revokeCalls,0);
  assert.equal(ownerRefresh.state.consent.provider_revocation_requested_at,undefined);

  const ongoing = await verifiedFixture();
  ongoing.state.tokens[0].recurring_details.status = 'cancellation_initiated';
  assert.equal((await registration.disable(owner,ongoing)).mandateCancellation,'pending');
  assert.equal(ongoing.state.revokeCalls,0,'a provider cancellation already in progress must not be submitted again');

  const scheduled = await verifiedFixture();
  const [scheduledToken] = scheduled.state.tokens;
  assert.equal(await registration.reconcileVerifiedMandate(owner, scheduled), 'unchanged');
  scheduledToken.recurring_details.status = 'paused';
  assert.equal(await registration.reconcileVerifiedMandate(owner, scheduled), 'unchanged');
  scheduled.state.tokens = [];
  assert.equal(await registration.reconcileVerifiedMandate(owner, scheduled), 'pending');
  scheduled.state.tokens = [scheduledToken];
  scheduled.state.currentlyOwned = false;
  await assert.rejects(registration.reconcileVerifiedMandate(owner, scheduled), /not_found/);
  scheduled.state.currentlyOwned = true;
  scheduledToken.method = 'card';
  await assert.rejects(registration.reconcileVerifiedMandate(owner, scheduled), /evidence_mismatch/);
  assert.equal(scheduled.state.revokeCalls, 0);
  assert.equal(scheduled.state.consent.provider_revoked_at, undefined);
  scheduledToken.method = 'upi';
  scheduledToken.recurring_details.status = 'cancelled';
  assert.equal(await registration.reconcileVerifiedMandate(owner, scheduled), 'confirmed');
  const readCount = scheduled.state.tokenReads;
  assert.equal(await registration.reconcileVerifiedMandate(owner, scheduled), 'unchanged');
  assert.equal(scheduled.state.tokenReads, readCount);

  const pending = await verifiedFixture();
  pending.state.consent.disabled_at = iso(now + 1);
  assert.equal(await registration.reconcileVerifiedMandate(owner, pending), 'pending');
  assert.equal(await registration.reconcileVerifiedMandate(owner, pending), 'pending');
  assert.equal(pending.state.revokeCalls, 1);
  pending.state.tokens[0].recurring_details.status = 'cancelled';
  assert.equal(await registration.reconcileVerifiedMandate(owner, pending), 'confirmed');
  assert.equal(pending.state.revokeCalls, 1);
  const expired = await verifiedFixture();
  expired.state.consent.provider_expires_at = iso(now);
  assert.equal(await registration.reconcileVerifiedMandate(owner, expired), 'unchanged');
  assert.equal(expired.state.tokenReads, 0);

  const deps = await verifiedFixture();
  const original = registration.reconcileCancelledToken;
  registration.reconcileCancelledToken = token => original(token,process.env,brand=>{
    assert.equal(brand,owner.brandId);
    return deps;
  });
  const app = express();
  app.use(express.json({ verify:(req,res,raw)=>{ req.rawBody=raw; } }),require('../routes/billingWebhook.routes'));
  const server = await new Promise(resolve=>{
    const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));
  });
  async function event(token, signed = true) {
    const body = JSON.stringify({event:'token.cancelled',payload:{token:{entity:token}}});
    const signature = createHmac('sha256',testEnv.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/',{
      method:'POST',headers:{'content-type':'application/json','x-razorpay-signature':signed ? signature : '0'},body
    });
    return response.status;
  }
  const payload = { id:tokenId,method:'upi',recurring_details:{status:'cancelled'} };
  try {
    assert.equal(await event(payload,false),401);
    assert.equal(await event({...payload,method:'card'}),200);
    assert.equal(await event({...payload,id:'token_WrongTenant'}),200);
    assert.equal(deps.state.tokenReads,0);
    assert.equal(await event({...payload,id:'not-a-token'}),400);
    assert.equal(await event(payload),503,'signed delivery alone is not independent proof');
    deps.state.tokens=[];
    assert.equal(await event(payload),503,'a missing token is not cancellation proof');
    assert.equal(deps.state.consent.disabled_at,null);
    deps.state.tokens=[{ id:tokenId,method:'upi',recurring:true,recurring_details:{status:'cancelled'} }];
    deps.state.currentlyOwned=false;
    assert.equal(await event(payload),503,'ownership changed before applying evidence');
    assert.equal(deps.state.consent.disabled_at,null);
    deps.state.currentlyOwned=true;
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED='false';
    assert.equal(await event(payload),200);
    assert.equal((await registration.current(owner,deps)).consent.mandateCancellation,'confirmed');
    const reads=deps.state.tokenReads;
    assert.equal(await event(payload),200);
    assert.equal(deps.state.tokenReads,reads,'confirmed replay needs no provider call');
    assert.equal(deps.state.revokeCalls,0);
    assert.equal(deps.state.consent.provider_revocation_requested_at,undefined);
    assert.equal(deps.state.tokenReads,reads);
  } finally {
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED=testEnv.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED;
    registration.reconcileCancelledToken=original;
    await new Promise(resolve=>server.close(resolve));
  }
}

(async()=>{
  await verifyRegistration();
  await verifyDisable();
  await verifyUnopenedCheckoutStatus();
  await verifyPriorMandateFence();
  await verifyGateway();
  await verifyRoutes();
  await verifyProviderCancellation();
  console.log('PASS Auto Top-up registration, owner isolation, and signed provider cancellation with independent read-back');
})().catch(error=>{console.error(error);process.exitCode=1;});
