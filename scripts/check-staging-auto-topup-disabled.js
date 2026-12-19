const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('dotenv');
const { isBillingTestDatabaseConfigured } = require('../config/env');

const workspace = 'teviq-billing-qa-e6904ffba856';
const supabase = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const backend = 'https://teviq-support-ai-staging.onrender.com';
const dashboard = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
const clerkInstance = 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale';

function verify(condition, message) {
  if (!condition) throw new Error(message);
}

function request(url, options) {
  return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
}

async function responseJson(response, label) {
  verify(response.ok, `${label} returned HTTP ${response.status}`);
  return response.json();
}

async function qaOwner(env) {
  const url = new URL('/rest/v1/client_workspace_owners', supabase);
  url.search = new URLSearchParams({ select: 'owner_user_id', brand_id: 'eq.' + workspace });
  const response = await request(url, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY }
  });
  const claims = await responseJson(response, 'Isolated QA ownership lookup');
  const owner = claims?.[0]?.owner_user_id;
  verify(Array.isArray(claims) && claims.length === 1 && /^user_[A-Za-z0-9]+$/.test(owner),
    'Expected one owner claim for the isolated QA workspace.');
  return owner;
}

function clerkRequest(env, path, body) {
  return request(new URL('/v1/' + path, 'https://api.clerk.com'), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + env.CLERK_SECRET_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function checkQuote(ownerToken) {
  const headers = { authorization: 'Bearer ' + ownerToken, origin: dashboard };
  const path = '/api/wallet-auto-top-up/' + workspace;
  const [subscription, quote, current] = await Promise.all([
    request(new URL('/api/subscriptions/' + workspace, backend), { headers }),
    request(new URL(path + '/quote?netPaise=10000', backend), { headers }),
    request(new URL(path + '/current', backend), { headers })
  ]);
  verify(subscription.status === 200, `QA owner subscription read returned HTTP ${subscription.status}`);
  verify(quote.headers.get('cache-control')?.includes('no-store'), 'The quote response is missing no-store caching.');
  if (current.ok) {
    const status = await current.json();
    verify(status.canRegister === false, 'The isolated QA workspace can start a new Auto Top-up registration.');
    verify(!status.pendingDebit, 'The isolated QA workspace has a pending Auto Top-up debit.');
  } else {
    verify(current.status === 503, `Auto Top-up status returned unexpected HTTP ${current.status}`);
  }
  verify(quote.status === 503, `Auto Top-up quote returned HTTP ${quote.status}. Expected HTTP 503 with registration disabled.`);
  console.log('PASS isolated QA owner billing read and disabled Auto Top-up quote.');
}

async function main() {
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  verify(isBillingTestDatabaseConfigured(env) && env.SUPABASE_URL === supabase
    && env.SUPABASE_SERVICE_ROLE_KEY && /^sk_test_[A-Za-z0-9]+$/.test(env.CLERK_SECRET_KEY),
  'The isolated Supabase and Clerk Development configuration is required.');
  const [health, instance, owner] = await Promise.all([
    request(new URL('/health', backend)).then(response => responseJson(response, 'Render staging health')),
    clerkRequest(env, 'instance').then(response => responseJson(response, 'Clerk Development instance')),
    qaOwner(env)
  ]);
  verify(health.ok === true && health.service === 'teviq-support-ai-backend' && health.environment === 'staging',
    'Unexpected Render staging health response.');
  verify(instance.id === clerkInstance && instance.environment_type === 'development', 'Unexpected Clerk instance.');
  const session = await responseJson(await clerkRequest(env, 'sessions', { user_id: owner }), 'Clerk QA session creation');
  verify(/^sess_[A-Za-z0-9]+$/.test(session.id), 'Unexpected Clerk QA session ID.');
  try {
    verify(session.user_id === owner, 'Clerk session was issued for an unexpected subject.');
    const { jwt } = await responseJson(await clerkRequest(env, 'sessions/' + session.id + '/tokens', {}), 'Clerk QA session token');
    verify(typeof jwt === 'string' && jwt.split('.').length === 3, 'Invalid Clerk QA session token.');
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    const issuer = new URL(claims.iss);
    verify(claims.sub === owner && claims.sid === session.id && issuer.protocol === 'https:'
      && issuer.hostname.endsWith('.clerk.accounts.dev')
      && claims.exp > Date.now() / 1000 && claims.exp - Date.now() / 1000 <= 120, 'Unexpected Clerk QA token claims.');
    await checkQuote(jwt);
  } finally {
    const revoked = await responseJson(await clerkRequest(env, 'sessions/' + session.id + '/revoke', {}), 'Clerk QA session revocation');
    verify(revoked.status === 'revoked', 'The temporary QA session revocation was not confirmed.');
    console.log('Temporary Clerk Development session revoked.');
  }
}

main().catch(error => {
  console.error('Staging Auto Top-up guard check failed:', error.message);
  process.exitCode = 1;
});
