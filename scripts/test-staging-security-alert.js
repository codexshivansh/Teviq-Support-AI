const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { createStagingSecurityReporter } = require("../services/stagingSecurityAlert.service");

const timestamp = Date.parse("2026-12-27T15:00:00Z");
const secret = "synthetic-rejected-bearer-fixture";
const probeId = "0123456789abcdef".repeat(2);
const origin = "https://o123.ingest.us.sentry.io";
const env = {
  NODE_ENV: "staging",
  RENDER_SERVICE_ID: "srv-dca78gu8bjmc7395jsd0",
  RENDER_GIT_COMMIT: "1".repeat(40),
  SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
  ISOLATED_TEST_SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
  PRODUCTION_SUPABASE_URL: "https://production-fixture.supabase.co",
  STAGING_SECURITY_SENTRY_ENABLED: "true",
  STAGING_SECURITY_SENTRY_DSN: `https://${"2".repeat(32)}@o123.ingest.us.sentry.io/456`,
  STAGING_SECURITY_SENTRY_REVIEWED_TARGET: `${origin}/456`,
  STAGING_SECURITY_SENTRY_MODE: "probe",
  STAGING_SECURITY_SENTRY_PROBE_SHA256: createHash("sha256").update(secret).digest("hex"),
  STAGING_SECURITY_SENTRY_PROBE_ID: probeId,
  STAGING_SECURITY_SENTRY_PROBE_EXPIRES_AT: "2026-12-27T16:00:00Z"
};

test("only the authorized probe submits a sanitized envelope without redirects", async () => {
  const calls = [];
  let time = timestamp;
  const reader = createStagingSecurityReporter({ env, now: () => time, request: async (...args) => {
    calls.push(args);
    return new Response(null, { status: 200 });
  } });

  assert.equal((await reader("other bearer")).status, "disabled");
  const results = await Promise.all([reader(secret), reader(secret)]);
  assert.deepEqual(results, [{ status: "submitted", eventId: probeId }, { status: "throttled" }]);
  time += 20 * 60 * 1000;
  assert.equal((await reader(secret)).status, "throttled");
  assert.equal(calls.length, 1);
  const [[url, options]] = calls;
  assert.equal(url, `${origin}/api/456/envelope/`);
  assert.equal(options.redirect, "error");
  assert.equal(options.method, "POST");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers["X-Sentry-Auth"], `Sentry sentry_version=7, sentry_key=${"2".repeat(32)}`);
  const [header, item, payload] = options.body.split("\n").map(JSON.parse);
  assert.deepEqual(header, { event_id: probeId, sent_at: new Date(timestamp).toISOString() });
  assert.deepEqual(item, { type: "event" });
  assert.deepEqual(payload, {
    event_id: probeId, timestamp: new Date(timestamp).toISOString(), platform: "node", level: "warning",
    environment: "staging", release: env.RENDER_GIT_COMMIT,
    message: "Clerk token verification failed in isolated staging",
    fingerprint: ["teviq-staging-clerk-verification-failure"],
    tags: { teviq_event: "staging_security_alert" }
  });
  assert.ok(!options.body.includes(secret) && !options.body.includes("2".repeat(32)));
});

test("disabled, production, foreign service or database, wrong target and expired scopes never submit", async () => {
  for (const changed of [
    { STAGING_SECURITY_SENTRY_ENABLED: "false" }, { NODE_ENV: "production" }, { RENDER_SERVICE_ID: "other" },
    { PRODUCTION_SUPABASE_URL: env.SUPABASE_URL }, { RENDER_GIT_COMMIT: "invalid" },
    { SUPABASE_URL: "https://foreign.supabase.co", ISOLATED_TEST_SUPABASE_URL: "https://foreign.supabase.co" },
    { STAGING_SECURITY_SENTRY_REVIEWED_TARGET: `${origin}/999` },
    { STAGING_SECURITY_SENTRY_DSN: env.STAGING_SECURITY_SENTRY_DSN.replace("sentry.io", "foreign.example") },
    { STAGING_SECURITY_SENTRY_PROBE_EXPIRES_AT: "2026-12-27T14:59:00Z" },
    { STAGING_SECURITY_SENTRY_PROBE_EXPIRES_AT: "2026-12-27T16:31:00Z" },
    { STAGING_SECURITY_SENTRY_MODE: "" }
  ]) {
    let attempts = 0;
    const reader = createStagingSecurityReporter({ env: { ...env, ...changed }, now: () => timestamp,
      request: async () => { attempts += 1; } });
    assert.deepEqual(await reader(secret), { status: "disabled" });
    assert.equal(attempts, 0);
  }
});

test("monitor mode is bounded, obeys 429 backoff and does not retry failed delivery", async () => {
  let time = timestamp;
  let attempts = 0;
  const reader = createStagingSecurityReporter({ env: { ...env, STAGING_SECURITY_SENTRY_MODE: "monitor" },
    now: () => time, request: async () => {
      attempts += 1;
      if (attempts === 1) return new Response(null, { status: 429, headers: { "Retry-After": "1800" } });
      throw new Error("synthetic transport detail");
    } });

  assert.equal((await reader(secret)).status, "rejected");
  time += 20 * 60 * 1000;
  assert.equal((await reader(secret)).status, "throttled");
  time += 10 * 60 * 1000;
  const result = await reader(secret);
  assert.equal(result.status, "unconfirmed");
  assert.match(result.eventId, /^[a-f0-9]{32}$/);
  assert.equal((await reader(secret)).status, "throttled");
  assert.equal(attempts, 2);
});

test("a failed send cannot change the Clerk 401 or expose request and provider details", async (t) => {
  const clerkPath = require.resolve("@clerk/backend");
  const oldClerkModule = require.cache[clerkPath];
  require.cache[clerkPath] = { exports: { verifyToken: async () => {
    throw new TypeError("synthetic private Clerk error detail");
  } } };
  const middlewarePath = require.resolve("../middleware/clerkAuth.middleware");
  const oldFetch = global.fetch;
  const keys = Object.keys({ ...env, CLERK_SECRET_KEY: "", BILLING_TEST_ENABLED: "" });
  const oldEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    global.fetch = oldFetch;
    delete require.cache[middlewarePath];
    if (oldClerkModule) require.cache[clerkPath] = oldClerkModule;
    else delete require.cache[clerkPath];
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env, { CLERK_SECRET_KEY: "sk_test_fixture", BILLING_TEST_ENABLED: "false" });
  const reporter = require("../services/stagingSecurityAlert.service");
  let payload;
  t.mock.method(reporter, "reportClerkVerificationFailure", createStagingSecurityReporter({
    env, now: () => timestamp, request: async (_url, options) => {
      payload = options.body;
      throw new Error("synthetic private provider transport detail");
    }
  }));
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(console, "info", () => {});
  const { requireClerkAuth } = require(middlewarePath);
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; }
  };
  const input = { get: (field) => field === "authorization" ? `Bearer ${secret}` : undefined };
  await requireClerkAuth(input, response, () => assert.fail("denied request reached the protected handler"));
  assert.equal(response.statusCode, 401);
  assert.equal(response.body.error, "invalid_token");
  assert.equal(errors.mock.calls[0].arguments[1].errorName, "TypeError");
  assert.match(payload, /staging_security_alert/);
  assert.doesNotMatch(payload + JSON.stringify(errors.mock.calls[0].arguments), /private.*detail|rejected-bearer/);
});
