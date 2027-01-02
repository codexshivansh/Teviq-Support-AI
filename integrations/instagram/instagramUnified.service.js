const { isBillingTestDatabaseConfigured } = require('../../config/env');
const { encryptValue, decryptValue } = require('../../services/shopifyCredentials.service');

const MODE = 'unified';
const SCOPES = ['instagram_basic', 'instagram_manage_messages'];
const GRAPH = 'https://graph.facebook.com/v27.0';
const STAGING_APP_ID = '1504217235250633';
const STAGING_ACCOUNT_ID = '17841412423284987';

function failure(code, statusCode = 503) {
  return Object.assign(new Error('Instagram staging authorization could not be verified.'), { code, statusCode });
}

function isUnified() { return process.env.INSTAGRAM_LOGIN_MODE === MODE; }

function getUnifiedConfig() {
  const config = {
    appId: String(process.env.INSTAGRAM_UNIFIED_META_APP_ID || '').trim(),
    appSecret: String(process.env.INSTAGRAM_UNIFIED_META_APP_SECRET || '').trim(),
    configId: String(process.env.INSTAGRAM_UNIFIED_CONFIG_ID || '').trim(),
    brandId: String(process.env.INSTAGRAM_UNIFIED_BRAND_ID || '').trim(),
    accountId: STAGING_ACCOUNT_ID,
    username: 'helloteviq'
  };
  config.configured = isUnified() && process.env.NODE_ENV === 'staging' &&
    isBillingTestDatabaseConfigured() && config.appId === STAGING_APP_ID &&
    /^\d+$/.test(config.configId) && Boolean(config.appSecret) &&
    config.brandId === 'teviq-billing-qa-7c1dd417ec11';
  return config;
}

function assertUnified() {
  const config = getUnifiedConfig();
  if (!config.configured) throw failure('instagram_unified_not_configured');
  return config;
}

// Metadata travels inside the existing authenticated ciphertext, preserving
// atomic channel ownership writes without changing the shared database RPC.
function encodeUnifiedCredential(authorization, config) {
  return JSON.stringify(encryptValue(JSON.stringify({
    format: 'teviq-instagram-unified-v1', accessToken: authorization.accessToken,
    clientBusinessId: authorization.clientBusinessId, configId: config.configId,
    appId: config.appId, accountId: authorization.instagramUserId,
    brandId: config.brandId
  })));
}

function readCredential(connection) {
  const value = decryptValue(connection.access_token_encrypted);
  if (!value.startsWith('{')) return { accessToken: value, loginMode: 'instagram' };
  let stored;
  try { stored = JSON.parse(value); } catch { throw failure('instagram_credential_invalid'); }
  const config = assertUnified();
  if (stored.format !== 'teviq-instagram-unified-v1' ||
      typeof stored.accessToken !== 'string' || !stored.accessToken ||
      !/^\d+$/.test(stored.clientBusinessId || '') ||
      stored.appId !== config.appId || stored.configId !== config.configId ||
      stored.accountId !== config.accountId || stored.accountId !== connection.instagram_user_id ||
      stored.brandId !== config.brandId || stored.brandId !== connection.brand_id) {
    throw failure('instagram_credential_scope_mismatch');
  }
  return { ...stored, loginMode: MODE };
}

function graphBase(loginMode = 'instagram') {
  if (loginMode === MODE) { assertUnified(); return GRAPH; }
  if (loginMode !== 'instagram') throw failure('instagram_login_mode_invalid');
  return `https://graph.instagram.com/${process.env.INSTAGRAM_GRAPH_API_VERSION || 'v26.0'}`;
}

async function providerJson(url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  } catch { throw failure('instagram_unified_transport_failed', 502); }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.error) throw failure('instagram_unified_provider_failed', 502);
  return body;
}

async function exchangeUnifiedCode(code, redirectUri) {
  const config = assertUnified();
  // Meta documents server-side GET code exchange. Never log this URL or errors
  // from fetch: it contains credentials. Later API calls use Bearer headers.
  const url = new URL(`${GRAPH}/oauth/access_token`);
  Object.entries({ client_id: config.appId, client_secret: config.appSecret, code,
    redirect_uri: redirectUri }).forEach(([key, value]) => url.searchParams.set(key, value));
  const token = await providerJson(url);
  if (typeof token.access_token !== 'string' || !token.access_token) throw failure('instagram_invalid_token_response', 502);
  const expiresIn = token.expires_in == null ? null : Number(token.expires_in);
  if (expiresIn !== null && (!Number.isFinite(expiresIn) || expiresIn < 0)) throw failure('instagram_invalid_token_response', 502);
  const headers = { Authorization: `Bearer ${token.access_token}` };
  const business = await providerJson(`${GRAPH}/me?fields=client_business_id`, { headers });
  if (!/^\d+$/.test(business.client_business_id || '')) throw failure('instagram_business_missing_id', 502);
  const accounts = await providerJson(`${GRAPH}/me/assigned_instagram_accounts?fields=id,username&limit=100`, { headers });
  // Staging accepts only the approved old account. Reject ambiguous or broader
  // asset grants rather than accidentally binding production or another brand.
  if (!Array.isArray(accounts.data) || accounts.data.length !== 1 || accounts.paging?.next ||
      String(accounts.data[0].id) !== config.accountId ||
      String(accounts.data[0].username || '').toLowerCase() !== config.username) {
    throw failure('instagram_unified_account_mismatch', 400);
  }
  return { instagramUserId: config.accountId, username: config.username,
    accessToken: token.access_token, expiresIn, clientBusinessId: String(business.client_business_id), scopes: SCOPES };
}

module.exports = { MODE, SCOPES, isUnified, getUnifiedConfig, assertUnified, encodeUnifiedCredential,
  readCredential, graphBase, exchangeUnifiedCode };
