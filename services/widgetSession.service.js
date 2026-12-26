const crypto = require('node:crypto');
const TTL_SECONDS = 24 * 60 * 60;

function getSecret() {
  const secret = process.env.WIDGET_SESSION_SECRET;
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    const error = new Error('Widget sessions are not configured. Please contact support.');
    error.statusCode = 503;
    error.code = 'widget_session_not_configured';
    throw error;
  }
  return secret;
}

function sign(value, secret) {
  return crypto.createHmac('sha256', secret).update(value).digest();
}

function resolveChatSession(brandId, token, now, identity) {
  const secret = getSecret();
  const seconds = Math.floor(now / 1000);
  const version = identity ? 2 : 1;
  const customerPattern = identity ? /^playground_[0-9a-f-]{36}$/ : /^widget_[0-9a-f-]{36}$/;
  if (typeof token === 'string' && token.length <= 2048) {
    try {
      const parts = token.split('.');
      if (parts.length !== 2 || !/^[a-zA-Z0-9_-]+$/.test(parts[0]) || !/^[a-zA-Z0-9_-]{43}$/.test(parts[1])) throw new Error('invalid');
      const supplied = Buffer.from(parts[1], 'base64url');
      const expected = sign(parts[0], secret);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) throw new Error('invalid');
      const session = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      if (session.v !== version || session.brand !== brandId || !customerPattern.test(session.customer) ||
          (identity && (session.user !== identity.userId || session.clerkSession !== identity.sessionId)) ||
          !Number.isInteger(session.exp) || session.exp <= seconds || session.exp > seconds + TTL_SECONDS) throw new Error('invalid');
      return { customerId: session.customer, token, expiresAt: new Date(session.exp * 1000).toISOString() };
    } catch (_) { /* Invalid tokens receive a new isolated session, never legacy history. */ }
  }
  const session = {
    v: version, brand: brandId, customer: `${identity ? 'playground' : 'widget'}_${crypto.randomUUID()}`,
    exp: seconds + TTL_SECONDS,
    ...(identity && { user: identity.userId, clerkSession: identity.sessionId })
  };
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
  return { customerId: session.customer, token: `${payload}.${sign(payload, secret).toString('base64url')}`,
    expiresAt: new Date(session.exp * 1000).toISOString() };
}

function resolveWidgetSession(brandId, token, now = Date.now()) {
  return resolveChatSession(brandId, token, now, null);
}

function resolvePlaygroundSession(brandId, token, { userId, sessionId } = {}, now = Date.now()) {
  if (typeof userId !== 'string' || !userId || typeof sessionId !== 'string' || !sessionId) {
    const error = new Error('An authenticated Playground session is required.');
    error.statusCode = 403;
    throw error;
  }
  return resolveChatSession(brandId, token, now, { userId, sessionId });
}

const REGIONAL_WEBSITE_SESSION_VERSION = 3;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRegionalWebsiteSessionScope(scope) {
  const { brandId, installationId, revision, origin } = scope || {};
  if (typeof brandId !== 'string' || !/^[a-z0-9-]+$/.test(brandId) || brandId === 'teviq' ||
      typeof installationId !== 'string' || !UUID.test(installationId) ||
      !Number.isInteger(revision) || revision < 1 || revision > 2147483647 ||
      typeof origin !== 'string' || origin.length > 267 || !origin.startsWith('https://')) return false;
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && parsed.hostname.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(parsed.hostname);
  } catch {
    return false;
  }
}

function signRegionalWebsitePayload(payload) {
  return sign('teviq-regional-website-session-v3:' + payload, getSecret());
}

// This signer builds a prospective session. Independently authenticated site
// bootstrap evidence must bind its exact fingerprint before any operation.
function createRegionalWebsiteSession(scope, now = Date.now()) {
  if (!isRegionalWebsiteSessionScope(scope) || !Number.isFinite(now)) throw new Error('Invalid Website session scope');
  const iat = Math.floor(now / 1000);
  const { brandId, installationId, revision, origin } = scope;
  const claims = {
    v: REGIONAL_WEBSITE_SESSION_VERSION, brandId, installationId, revision, origin,
    customerId: 'widget_' + crypto.randomUUID(), iat, exp: iat + TTL_SECONDS
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return payload + '.' + signRegionalWebsitePayload(payload).toString('base64url');
}

// Mint a deterministic token only after authenticating a signed QA relay.
// The scoped conversation stays stable while each operation binds a fresh proof.
function createRegionalWebsiteRelaySession(scope, { conversationId, requestId, issuedAt }) {
  if (!isRegionalWebsiteSessionScope(scope) || !UUID_V4.test(conversationId) ||
      !UUID_V4.test(requestId) || !Number.isSafeInteger(issuedAt)) throw new Error('Invalid Website relay scope');
  const iat = Math.floor(issuedAt / 1000);
  const { brandId, installationId, revision, origin } = scope;
  const bytes = sign(JSON.stringify(['teviq-regional-website-qa-customer-v1',
    brandId, installationId, revision, origin, conversationId]), getSecret()).subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const opaqueId = bytes.toString('hex').replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
  const claims = { v: REGIONAL_WEBSITE_SESSION_VERSION, brandId, installationId, revision, origin,
    customerId: 'widget_' + opaqueId, iat, exp: iat + TTL_SECONDS, requestId };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return payload + '.' + signRegionalWebsitePayload(payload).toString('base64url');
}

function verifyRegionalWebsiteSession(token, scope, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048 || !isRegionalWebsiteSessionScope(scope) || !Number.isFinite(now)) return null;
  const [payload, signature, extra] = token.split('.');
  if (extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(payload) ||
      typeof signature !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const decoded = Buffer.from(payload, 'base64url');
  const supplied = Buffer.from(signature, 'base64url');
  if (decoded.toString('base64url') !== payload || supplied.toString('base64url') !== signature) return null;
  const expected = signRegionalWebsitePayload(payload);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;

  let claims;
  try {
    claims = JSON.parse(decoded.toString('utf8'));
  } catch {
    return null;
  }
  const seconds = Math.floor(now / 1000);
  if (!claims || claims.v !== REGIONAL_WEBSITE_SESSION_VERSION ||
      claims.brandId !== scope.brandId || claims.installationId !== scope.installationId ||
      claims.revision !== scope.revision || claims.origin !== scope.origin ||
      typeof claims.customerId !== 'string' || !claims.customerId.startsWith('widget_') ||
      !UUID_V4.test(claims.customerId.slice('widget_'.length)) ||
      !Number.isInteger(claims.iat) || claims.iat > seconds || !Number.isInteger(claims.exp) ||
      claims.exp <= seconds || claims.exp !== claims.iat + TTL_SECONDS) return null;

  const fingerprint = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  return {
    version: claims.v, brandId: claims.brandId, installationId: claims.installationId,
    revision: claims.revision, origin: claims.origin, customerId: claims.customerId,
    expiresAt: new Date(claims.exp * 1000).toISOString(), fingerprint
  };
}

function fingerprintWidgetRequest(message, context) {
  return sign(JSON.stringify(['teviq-widget-request-v1', message, context]), getSecret()).toString('hex');
}

module.exports = {
  resolveWidgetSession, resolvePlaygroundSession, fingerprintWidgetRequest, TTL_SECONDS,
  createRegionalWebsiteSession, createRegionalWebsiteRelaySession, verifyRegionalWebsiteSession
};
