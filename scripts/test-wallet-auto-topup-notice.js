const assert = require('node:assert/strict');
const { createBillingGateway } = require('../services/billingGateway.service');
const { ensureNotice } = require('../services/walletAutoTopupNotice.service');

const brandId = 'qa-wallet';
const reservationId = 'a10ef0eb-1463-4a80-9202-a9f0dbd6964d';
const receipt = 'wa_' + reservationId.replaceAll('-', '');
const orderId = 'order_Notice';
const token = 'token_Notice$UPI';
const customer = 'cust_AutoTopupQa';
const now = Math.floor(Date.now() / 1000);
const env = {
  NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'true',
  WALLET_AUTO_TOPUP_NOTICE_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: brandId,
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture'
};

async function main() {
  const consent = {
    provider_customer_id: customer, provider_token_id: token, provider_max_debit_paise: '59000',
    verified_at: new Date(now * 1000).toISOString(), provider_expires_at: new Date((now + 864000) * 1000).toISOString()
  };
  const reservation = { consent_id: 'consent', total_paise: '59000', currency: 'INR' };
  const calls = [];
  let confirmed = false;
  let orderFound = true;
  let remote = {
    id: orderId, entity: 'order', status: 'created', receipt, amount: 59000, currency: 'INR',
    amount_due: 59000, amount_paid: 0, attempts: 0, created_at: now,
    notification: { id: 'notification_Notice', token_id: token, payment_after: now + 90000 }
  };
  const gateway = createBillingGateway({
    keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET,
    fetchImpl: async (url, req) => {
      const { pathname, searchParams } = new URL(url);
      calls.push({ pathname, method: req.method, body: req.body && JSON.parse(req.body) });
      if (pathname === '/v1/orders' && req.method === 'POST') throw new Error('test_lost_create_response');
      let response;
      if (pathname === `/v1/customers/${customer}/tokens`) {
        response = { count: 1, items: [{ id: token, method: 'upi', recurring: true, recurring_details: {
          status: confirmed ? 'confirmed' : 'cancelled'
        } }] };
      } else if (pathname === '/v1/orders' && searchParams.get('receipt') === receipt) {
        response = orderFound ? { count: 1, items: [{ id: orderId, receipt }] } : { count: 0, items: [] };
      } else if (pathname === '/v1/orders/' + orderId) {
        response = remote;
      } else {
        assert.fail(`Unexpected provider request ${req.method} ${url}`);
      }
      return { ok: true, json: async () => response };
    }
  });
  const evidence = [];
  const db = {
    from(table) {
      const filters = {};
      const query = {
        select: () => query,
        eq(key, value) { filters[key] = value; return this; },
        async maybeSingle() {
          assert.equal(table, 'ai_wallet_auto_topup_registrations');
          assert.equal(filters.consent_id, 'consent');
          return { data: null };
        },
        async single() {
          assert.equal(filters.brand_id, brandId);
          if (table === 'ai_wallet_auto_topup_reservations') {
            assert.equal(filters.id, reservationId);
            return { data: { ...reservation } };
          }
          assert.equal(table, 'ai_wallet_auto_topup_consents');
          assert.equal(filters.id, 'consent');
          return { data: consent };
        }
      };
      return query;
    },
    rpc(name, args) {
      assert.equal(args.p_brand, brandId);
      assert.equal(args.p_id, reservationId);
      assert.equal(args.p_token, token);
      if (name === 'claim_wallet_auto_topup_notice') {
        assert.equal(args.p_customer, customer);
        reservation.notice_payment_after = now + 90000;
        return { single: async () => ({ data: { status: 'claimed', payment_after: String(now + 90000) } }) };
      }
      assert.equal(name, 'record_wallet_auto_topup_notice');
      assert.equal(args.p_order, orderId);
      assert.equal(args.p_receipt, receipt);
      assert.equal(args.p_total, 59000);
      assert.equal(args.p_payment_after, now + 90000);
      reservation.provider_order_id = args.p_order;
      evidence.push(args);
      return { data: args.p_delivered_at == null ? 'delivery_pending' : 'delivered' };
    }
  };

  const input = { brandId, reservationId };
  const run = () => ensureNotice(input, { env, db, gateway });
  for (const change of [{ NODE_ENV: 'production' }, { SUPABASE_URL: 'https://wrong.supabase.co' },
    { WALLET_AUTO_TOPUP_NOTICE_TEST_ENABLED: 'false' }, { WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: 'other' }]) {
    await assert.rejects(ensureNotice(input, { env: { ...env, ...change }, db, gateway }), /notice_unavailable/);
  }
  assert.equal(calls.length, 0);
  assert.equal(await run(), 'authorization_required');
  assert.equal(calls.some(call => call.method === 'POST'), false);
  confirmed = true;
  await assert.rejects(run, /test_lost_create_response/);
  assert.deepEqual(calls.filter(call => call.method === 'POST'), [{
    pathname: '/v1/orders', method: 'POST', body: {
      amount: 59000, currency: 'INR', payment_capture: true, receipt,
      notification: { token_id: token, payment_after: now + 90000 }
    }
  }]);
  orderFound = false;
  assert.equal(await run(), 'reconciliation_required');
  assert.equal(evidence.length, 0);
  orderFound = true;
  assert.equal(await run(), 'delivery_pending');
  const original = structuredClone(remote);
  for (const change of [{ attempts: 1 }, { amount_due: 58000 }, { amount_paid: 59000 },
    { receipt: 'other' }, { created_at: now - 1 },
    { notification: { ...original.notification, payment_after: now + 90001 } },
    { notification: { ...original.notification, token_id: 'token_Other' } }]) {
    remote = { ...original, ...change };
    await assert.rejects(run, /notice_order_evidence_mismatch/);
  }

  remote = { ...original, notification: { ...original.notification, status: 'delivered', delivered_at: now - 1 } };
  await assert.rejects(run, /notice_delivery_evidence_mismatch/);
  remote.notification.delivered_at = now + 60;
  await assert.rejects(run, /notice_delivery_evidence_mismatch/);
  remote.notification.delivered_at = now;
  assert.equal(await run(), 'delivered');
  assert.equal(evidence[1].p_delivered_at, now);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(calls.some(call => call.pathname.startsWith('/v1/payments')), false);
  console.log('Auto Top-up notice: staging gates, scoped UPI, exact decoupled order and read-back recovery passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
