const assert = require('node:assert/strict');
const { requireBrandAccess } = require('../middleware/brandAccess.middleware');

function check({ params = {}, body = {}, brandId = 'urban-demo' }) {
  let statusCode = null;
  let payload = null;
  let passed = false;
  const req = { auth: { userId: 'demo_urban_user', sessionType: 'demo', brandId }, params, body };
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; }
  };
  return Promise.resolve(requireBrandAccess(req, res, () => { passed = true; }))
    .then(() => ({ statusCode, payload, passed }));
}

(async () => {
  assert.equal((await check({ params: { brandId: 'urban-demo' } })).passed, true);
  assert.equal((await check({ body: { brandId: 'urban-demo' } })).passed, true);
  for (const request of [
    { params: { brandId: 'another-client' } },
    { body: { brandId: 'another-client' } },
    { params: {} },
    { params: { brandId: 'another-client' }, brandId: 'another-client' }
  ]) {
    const result = await check(request);
    assert.equal(result.passed, false);
    assert.equal(result.statusCode, 403);
    assert.equal(result.payload.error, 'brand_access_denied');
  }
  console.log('PASS demo session is limited to the sample workspace');
})().catch(error => { console.error(error); process.exitCode = 1; });
