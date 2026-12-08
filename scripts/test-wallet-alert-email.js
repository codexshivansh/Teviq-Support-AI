const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { stagingConfig, sendTestEmail, createEmailWorker } = require('../services/walletAlertEmail.service');

const env = {
  NODE_ENV: 'staging',
  BILLING_TEST_ENABLED: 'true',
  BILLING_ALERT_EMAIL_STAGING_ENABLED: 'true',
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co/',
  SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  CLERK_SECRET_KEY: 'sk_test_fixture',
  BILLING_ALERT_EMAIL_STAGING_BRAND_ID: 'workspace-fixture',
  BILLING_ALERT_EMAIL_STAGING_TO: 'delivered+wallet@resend.dev',
  BILLING_ALERT_RESEND_API_KEY: 're_fixture'
};
const config = stagingConfig(env);
assert.ok(config);
for (const unsafe of [
  { NODE_ENV: 'production' }, { BILLING_TEST_ENABLED: 'false' },
  { BILLING_ALERT_EMAIL_STAGING_ENABLED: 'false' },
  { SUPABASE_URL: 'https://live.supabase.co' }, { CLERK_SECRET_KEY: 'sk_live_fixture' },
  { BILLING_ALERT_EMAIL_STAGING_BRAND_ID: 'teviq' },
  { BILLING_ALERT_EMAIL_STAGING_TO: 'actual@example.com' },
  { BILLING_ALERT_EMAIL_STAGING_TO: 'delivered@resend.dev.evil.example' }
]) assert.equal(stagingConfig({ ...env, ...unsafe }), null);

const alert = {
  alert_id: randomUUID(), brand_id: config.brand, owner_user_id: 'owner-fixture',
  kind: 'included_usage', threshold_percent: 90,
  expires_at: new Date(Date.now() + 3600000).toISOString()
};
const verifiedUser = {
  id: alert.owner_user_id, primaryEmailAddressId: 'primary',
  emailAddresses: [{ id: 'primary', emailAddress: 'owner@example.com', verification: { status: 'verified' } }]
};

function harness({ user = verifiedUser, prepared = true, notification = alert } = {}) {
  let claimed = false;
  const calls = [];
  const worker = createEmailWorker({
    db: { async rpc(name, args) {
      calls.push({ name, args });
      if (name === 'claim_wallet_alert_email') {
        assert.equal(args.p_brand, config.brand);
        if (claimed) return { data: [] };
        claimed = true;
        return { data: [notification] };
      }
      return { data: name === 'prepare_wallet_alert_email' ? prepared : true };
    } },
    clerk: { users: { getUser: async () => user } },
    config,
    send: async ({ body }) => {
      calls.push({ name: 'send', body });
      return { status: 'accepted', providerId: randomUUID() };
    },
    report: () => {}
  });
  return { worker, calls };
}

async function main() {
  const allowed = harness();
  await Promise.all([allowed.worker.drain(), allowed.worker.drain()]);
  assert.equal(allowed.calls.filter(call => call.name === 'send').length, 1);
  const sent = allowed.calls.find(call => call.name === 'send');
  assert.deepEqual(sent.body.to, [config.to]);
  assert.match(sent.body.text, /90%/);
  assert.doesNotMatch(JSON.stringify(allowed.calls), /owner@example.com/);
  assert.match(allowed.calls.find(call => call.name === 'prepare_wallet_alert_email').args.p_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(allowed.calls.find(call => call.name === 'finish_wallet_alert_email').args.p_status, 'accepted');

  for (const options of [
    { user: { ...verifiedUser, primaryEmailAddressId: 'unknown' } },
    { user: { ...verifiedUser, banned: true } },
    { notification: { ...alert, brand_id: 'another-workspace' } },
    { notification: { ...alert, expires_at: '2020-01-01T00:00:00Z' } },
    { prepared: false }
  ]) {
    const rejected = harness(options);
    await rejected.worker.drain();
    assert.equal(rejected.calls.some(call => call.name === 'send'), false);
    assert.equal(rejected.calls.find(call => call.name === 'finish_wallet_alert_email').args.p_status, 'needs_review');
  }

  const providerId = randomUUID();
  const transports = [];
  for (const result of [503, 200, 422, 429, 200]) {
    const outcome = await sendTestEmail({ key: config.key, alertId: alert.alert_id, body: sent.body,
      request: async (url, options) => {
        assert.equal(url, 'https://api.resend.com/emails');
        assert.equal(options.redirect, 'error');
        transports.push([options.headers['Idempotency-Key'], options.body]);
        return { ok: result === 200, status: result, json: async () => ({ id: providerId }) };
      }
    });
    assert.deepEqual(outcome, result === 200 ? { status: 'accepted', providerId }
      : result === 422 ? { status: 'needs_review', error: 'provider_rejected' }
        : { status: 'queued', error: 'provider_uncertain' });
  }
  assert.ok(transports.every(transport => JSON.stringify(transport) === JSON.stringify(transports[0])));
  console.log('PASS staging email allowlist, verified recipients, send fencing, redaction and provider idempotency');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
