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

function fingerprintWidgetRequest(message, context) {
  return sign(JSON.stringify(['teviq-widget-request-v1', message, context]), getSecret()).toString('hex');
}

module.exports = { resolveWidgetSession, resolvePlaygroundSession, fingerprintWidgetRequest, TTL_SECONDS };
