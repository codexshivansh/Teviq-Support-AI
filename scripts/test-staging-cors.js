const assert = require('node:assert/strict');
const { corsOptionsDelegate, corsOrigin } = require('../config/cors');

const configuredOrigin = 'https://dashboard.example.test';
const otherOrigin = 'https://unlisted.example.test';

function allowed(origin) {
  let result;
  corsOrigin(origin, (error, value) => {
    result = error ? false : value;
  });
  return result;
}

process.env.ALLOWED_ORIGINS = configuredOrigin;
process.env.NODE_ENV = 'staging';
for (const billing of ['true', 'false', undefined]) {
  if (billing === undefined) delete process.env.BILLING_TEST_ENABLED;
  else process.env.BILLING_TEST_ENABLED = billing;

  assert.equal(allowed(configuredOrigin), true);
  assert.equal(allowed(otherOrigin), false);
  assert.equal(allowed(undefined), true);
}

corsOptionsDelegate({ path: '/api/chat' }, (error, options) => {
  assert.ifError(error);
  assert.equal(options.origin, true);
  assert.equal(options.credentials, false);
});

process.env.NODE_ENV = 'development';
process.env.BILLING_TEST_ENABLED = 'false';
assert.equal(allowed(otherOrigin), true);
process.env.BILLING_TEST_ENABLED = 'true';
assert.equal(allowed(otherOrigin), false);

process.env.NODE_ENV = 'production';
assert.equal(allowed('https://dashboard.teviq.in'), true);
assert.equal(allowed(otherOrigin), false);
console.log('PASS staging origin allowlist stays enabled with billing off');
