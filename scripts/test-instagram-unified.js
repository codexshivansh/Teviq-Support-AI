const assert = require('node:assert/strict');
const oauth = require('../integrations/instagram/instagramOAuth.service');
const unified = require('../integrations/instagram/instagramUnified.service');
const { sendInstagramMessage, resolveBrandFromInstagramAccountId } = require('../services/instagram.service');
const { enrichInstagramConversations } = require('../services/instagramCustomerProfiles.service');
const { refreshExpiringTokens } = require('../integrations/instagram/instagramTokenRefresh.service');
const { encryptValue } = require('../services/shopifyCredentials.service');
const originalFetch = global.fetch;
const originalEnv = { ...process.env };
const brandId = 'teviq-billing-qa-7c1dd417ec11';
Object.assign(process.env, {
  NODE_ENV: 'staging', INSTAGRAM_LOGIN_MODE: 'unified',
  INSTAGRAM_UNIFIED_META_APP_ID: '1504217235250633', INSTAGRAM_UNIFIED_META_APP_SECRET: 'synthetic-secret',
  INSTAGRAM_UNIFIED_CONFIG_ID: '12345', INSTAGRAM_UNIFIED_BRAND_ID: brandId,
  ISOLATED_TEST_BACKEND_URL: 'https://teviq-support-ai-staging.onrender.com',
  ISOLATED_TEST_DASHBOARD_URL: 'https://staging.example.test',
  SUPABASE_URL: 'https://isolated.example.test', ISOLATED_TEST_SUPABASE_URL: 'https://isolated.example.test',
  PRODUCTION_SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service', SHOPIFY_CREDENTIALS_SECRET: 'synthetic-encryption'
});
for (const key of ['PUBLIC_API_URL', 'DASHBOARD_URL', 'INSTAGRAM_REDIRECT_URI', 'WORKSPACE_TEAM_STAGING_ENABLED']) delete process.env[key];
let saved, connection, exchanges = 0, providerCalls = 0, failTransport = false;
let accounts = [{ id: '17841412423284987', username: 'helloteviq' }];
let businessId = '99999';
let expiry = 3600;
let expired = false;
global.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.hostname === 'isolated.example.test') {
    if (url.pathname.endsWith('/instagram_oauth_states')) {
      if (options.method === 'POST') { saved = JSON.parse(options.body); return Response.json([]); }
      if (url.searchParams.has('state_hash')) {
        const state = saved; saved = null;
        if (state && expired) state.expires_at = '2000-01-01T00:00:00Z';
        return Response.json(state ? [state] : []);
      }
      return Response.json([]);
    }
    if (url.pathname.endsWith('/instagram_connections')) {
      if (options.method === 'POST') connection = JSON.parse(options.body);
      if (options.method === 'PATCH') Object.assign(connection, JSON.parse(options.body));
      return Response.json(connection ? [connection] : []);
    }
    throw new Error('Unexpected storage request');
  }
  providerCalls++;
  assert.equal(url.hostname, 'graph.facebook.com', 'Unified tokens must never reach legacy host');
  assert.ok(url.pathname.startsWith('/v27.0/'));
  if (url.pathname.endsWith('/oauth/access_token')) {
    exchanges++;
    assert.equal(options.redirect, 'error');
    assert.equal(url.searchParams.get('client_id'), '1504217235250633');
    assert.equal(url.searchParams.get('client_secret'), 'synthetic-secret');
    assert.equal(url.searchParams.get('code'), 'synthetic-code');
    assert.equal(url.searchParams.get('redirect_uri'), `${process.env.ISOLATED_TEST_BACKEND_URL}/api/instagram/oauth/callback`);
    if (failTransport) throw new Error('synthetic-secret synthetic-token leaked URL');
    return Response.json({ access_token: 'synthetic-token', expires_in: expiry });
  }
  assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
  assert.equal(url.searchParams.has('access_token'), false);
  if (url.pathname.endsWith('/me')) return Response.json({ id: 'system-user-not-instagram', client_business_id: businessId });
  if (url.pathname.endsWith('/assigned_instagram_accounts')) return Response.json({ data: accounts });
  if (url.pathname.endsWith('/test-sender')) return Response.json({ username: 'synthetic_sender', name: 'Synthetic Sender' });
  if (url.pathname.endsWith('/messages')) {
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { recipient: { id: 'test-sender' }, message: { text: 'Synthetic staging response' } });
    return Response.json({ message_id: 'synthetic-message' });
  }
  throw new Error('Unexpected provider request');
};
async function start() {
  const result = await oauth.beginOauth({ brandId, clerkUserId: 'synthetic-owner' });
  const url = new URL(result.authorizationUrl);
  assert.equal(url.origin, 'https://www.facebook.com');
  assert.equal(url.searchParams.get('config_id'), '12345');
  assert.equal(url.searchParams.has('scope'), false);
  assert.equal(url.searchParams.has('client_secret'), false);
  return { state: url.searchParams.get('state'), code: 'synthetic-code' };
}
async function run() {
  assert.equal(oauth.isInstagramOauthConfigured(), true);
  await assert.rejects(oauth.beginOauth({ brandId: 'teviq', clerkUserId: 'owner' }), { code: 'instagram_workspace_mismatch' });
  const query = await start();
  const result = await oauth.completeOauth(query);
  assert.equal(result.connection.instagramUserId, '17841412423284987');
  assert.equal(result.connection.username, 'helloteviq');
  assert.equal(JSON.stringify(result).includes('synthetic-token'), false);
  assert.equal(connection.access_token_encrypted.includes('synthetic-token'), false);
  assert.deepEqual(connection.scopes, unified.SCOPES);
  const credential = unified.readCredential(connection);
  assert.equal(credential.loginMode, 'unified');
  assert.equal(credential.clientBusinessId, '99999');
  assert.equal(credential.configId, '12345');
  const resolved = await resolveBrandFromInstagramAccountId('17841412423284987');
  assert.equal(resolved.loginMode, 'unified');
  await sendInstagramMessage({ instagramAccountId: resolved.instagramAccountId,
    to: 'test-sender', text: 'Synthetic staging response', accessToken: resolved.accessToken, loginMode: resolved.loginMode });
  const inbox = await enrichInstagramConversations({ brandId, conversations: [
    { channel: 'instagram', customerId: 'test-sender', customer: 'test-sender' },
    { channel: 'widget', customerId: 'test-sender', customer: 'Website visitor' }
  ] });
  assert.equal(inbox[0].customer, '@synthetic_sender');
  assert.equal(inbox[0].customerId, 'test-sender');
  assert.equal(inbox[1].customer, 'Website visitor');
  assert.equal(JSON.stringify(inbox).includes('synthetic-token'), false);
  const afterSuccess = exchanges;
  await assert.rejects(oauth.completeOauth(query), { code: 'instagram_oauth_state_missing' });
  assert.equal(exchanges, afterSuccess);
  assert.throws(() => unified.readCredential({ ...connection, brand_id: 'other' }), { code: 'instagram_credential_scope_mismatch' });

  for (const bad of [[], [{ id: '17841451534110336', username: 'teviq.ai' }],
    [{ id: '17841412423284987', username: 'wrong' }], [...accounts, { id: '2', username: 'other' }]]) {
    const previous = connection;
    accounts = bad;
    await assert.rejects(oauth.completeOauth(await start()), { code: 'instagram_unified_account_mismatch' });
    assert.equal(connection, previous, 'Invalid assets cannot replace a connection');
  }
  accounts = [{ id: '17841412423284987', username: 'helloteviq' }];
  businessId = '';
  await assert.rejects(oauth.completeOauth(await start()), { code: 'instagram_business_missing_id' });
  businessId = '99999';
  expiry = -1;
  await assert.rejects(oauth.completeOauth(await start()), { code: 'instagram_invalid_token_response' });
  expiry = 0;
  await oauth.completeOauth(await start());
  assert.equal(connection.token_expires_at, null);
  failTransport = true;
  await assert.rejects(oauth.completeOauth(await start()), error =>
    error.code === 'instagram_unified_transport_failed' && !String(error).includes('synthetic-secret'));
  failTransport = false;
  expired = true;
  const beforeExpired = exchanges;
  await assert.rejects(oauth.completeOauth(await start()), { code: 'instagram_oauth_state_expired' });
  assert.equal(exchanges, beforeExpired);
  expired = false;
  const changedConfig = await start();
  process.env.INSTAGRAM_UNIFIED_CONFIG_ID = '6789';
  await assert.rejects(oauth.completeOauth(changedConfig), { code: 'instagram_oauth_config_changed' });
  process.env.INSTAGRAM_UNIFIED_CONFIG_ID = '12345';
  const previousCalls = providerCalls;
  for (const [key, value] of [['NODE_ENV', 'production'], ['INSTAGRAM_UNIFIED_META_APP_ID', '2634541686987956'],
    ['INSTAGRAM_UNIFIED_CONFIG_ID', ''], ['SUPABASE_URL', process.env.PRODUCTION_SUPABASE_URL],
    ['INSTAGRAM_REDIRECT_URI', 'https://teviq-support-ai-backend.onrender.com/api/instagram/oauth/callback']]) {
    const previous = process.env[key]; process.env[key] = value;
    assert.equal(oauth.isInstagramOauthConfigured(), false, key);
    await assert.rejects(oauth.beginOauth({ brandId, clerkUserId: 'owner' }), { code: 'instagram_oauth_not_configured' });
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
  assert.equal(providerCalls, previousCalls);
  // Unified tokens nearing expiry must never go through the legacy refresh API.
  connection.token_expires_at = new Date(Date.now() + 3600000).toISOString();
  connection.token_issued_at = '2020-01-01T00:00:00Z';
  await refreshExpiringTokens();
  assert.equal(connection.status, 'error');
  assert.equal(providerCalls, previousCalls);
  const legacy = unified.readCredential({ access_token_encrypted: encryptValue('legacy-token') });
  assert.deepEqual(legacy, { accessToken: 'legacy-token', loginMode: 'instagram' });
  process.env.NODE_ENV = 'production';
  assert.equal(unified.graphBase('instagram'), 'https://graph.instagram.com/v26.0');
  assert.throws(() => unified.graphBase('unified'), { code: 'instagram_unified_not_configured' });
  console.log('PASS Unified OAuth, isolated account/workspace, encrypted provider binding, replay, failure redaction, routing and refresh isolation.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  global.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});
