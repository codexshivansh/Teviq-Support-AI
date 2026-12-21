const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  createRegionalWebsiteSession, verifyRegionalWebsiteSession,
  resolveWidgetSession, resolvePlaygroundSession, TTL_SECONDS
} = require('../services/widgetSession.service');

process.env.WIDGET_SESSION_SECRET = 'isolated-website-session-fixture-only';
const now = Date.now();
const scope = {
  brandId: 'site-a', installationId: 'aa090000-0000-4000-8000-000000000001',
  revision: 17, origin: 'https://shop.example.test:8443'
};
const token = createRegionalWebsiteSession(scope, now);
const claims = verifyRegionalWebsiteSession(token, scope, now);
assert.deepEqual(claims, {
  version: 3, ...scope, customerId: claims.customerId,
  expiresAt: new Date((Math.floor(now / 1000) + TTL_SECONDS) * 1000).toISOString(),
  fingerprint: createHash('sha256').update(token).digest('hex')
});
assert.match(claims.customerId, /^widget_/);
assert.equal(verifyRegionalWebsiteSession(token, { ...scope, brandId: 'site-b' }, now), null);
assert.equal(verifyRegionalWebsiteSession(token, { ...scope, revision: 18 }, now), null);
assert.equal(verifyRegionalWebsiteSession(token, {
  ...scope, installationId: 'aa090000-0000-4000-8000-000000000002'
}, now), null);
assert.equal(verifyRegionalWebsiteSession(token, { ...scope, origin: 'https://shop.example.test' }, now), null);
for (const origin of [undefined, 'https://SHOP.example.test:8443', scope.origin + '/']) {
  assert.equal(verifyRegionalWebsiteSession(token, { ...scope, origin }, now), null);
  assert.throws(() => createRegionalWebsiteSession({ ...scope, origin }, now), /Invalid Website session scope/);
}
assert.equal(verifyRegionalWebsiteSession(token, scope, now + TTL_SECONDS * 1000), null);
assert.equal(verifyRegionalWebsiteSession(token + '.suffix', scope, now), null);
const [payload, signature] = token.split('.');
const forged = Buffer.from(JSON.stringify({
  ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), revision: 18
})).toString('base64url');
assert.equal(verifyRegionalWebsiteSession(forged + '.' + signature, { ...scope, revision: 18 }, now), null);
const legacy = resolveWidgetSession(scope.brandId, null, now);
assert.equal(resolveWidgetSession(scope.brandId, legacy.token, now).token, legacy.token);
assert.equal(verifyRegionalWebsiteSession(legacy.token, scope, now), null);
assert.notEqual(resolveWidgetSession(scope.brandId, token, now).customerId, claims.customerId);
const actor = { userId: 'fixture-user', sessionId: 'fixture-session' };
const playground = resolvePlaygroundSession(scope.brandId, null, actor, now);
assert.equal(resolvePlaygroundSession(scope.brandId, playground.token, actor, now).token, playground.token);
assert.equal(verifyRegionalWebsiteSession(playground.token, scope, now), null);
console.log('PASS isolated regional Website v3 signed scope, exact fingerprint and legacy token compatibility');
