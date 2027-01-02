const assert = require("node:assert/strict");
const { beginOauth, completeOauth, isInstagramOauthConfigured, REQUIRED_SCOPES } =
  require("../integrations/instagram/instagramOAuth.service");
const { oauthCallback } = require("../controllers/instagram.controller");
const { getConnectionByBrandId } = require("../integrations/instagram/instagramConnection.store");

process.env.INSTAGRAM_APP_ID = "test-app-id";
process.env.INSTAGRAM_APP_SECRET = "test-app-secret";
process.env.INSTAGRAM_REDIRECT_URI = "https://api.example.test/api/instagram/oauth/callback";
process.env.DASHBOARD_URL = "https://dashboard.example.test";
process.env.SHOPIFY_CREDENTIALS_SECRET = "test-encryption-secret";
process.env.SUPABASE_URL = "https://supabase.example.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";

const originalFetch = global.fetch;
let savedState;
let savedConnection;
let exchanges = 0;
let rejectedExchange = false;
let storageFailure = false;
const responses = [
  { access_token: "short-lived-token", user_id: "ig-user-789" },
  { access_token: "long-lived-token", expires_in: 5184000 },
  { user_id: "ig-user-789", username: "helloteviq" }
];

global.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "127.0.0.1" && url.pathname.endsWith("/rpc/workspace_team_role")) {
    assert.deepEqual(JSON.parse(options.body), { p_brand_id: "teviq", p_user_id: "user-1" });
    return new Response(JSON.stringify("admin"), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (["supabase.example.test", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("/instagram_oauth_states")) {
    if (options.method === "POST") {
      savedState = JSON.parse(options.body);
      return new Response("[]", { status: 201 });
    }
    if (options.method === "DELETE" && url.searchParams.has("state_hash")) {
      return new Response(JSON.stringify(savedState ? [savedState] : []), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  }
  if (url.hostname === "api.instagram.com" && url.pathname.endsWith("/oauth/access_token")) {
    exchanges += 1;
    assert.equal(options.method, "POST");
    assert.equal(new URLSearchParams(options.body).get("code"), "test-code");
    if (rejectedExchange) {
      return Response.json({ error: { message: "synthetic private OAuth detail" } }, { status: 400 });
    }
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  }
  if (url.hostname === "graph.instagram.com" && url.pathname === "/access_token") {
    assert.equal(url.searchParams.get("grant_type"), "ig_exchange_token");
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  }
  if (url.hostname === "graph.instagram.com" && url.pathname === "/me") {
    assert.equal(url.searchParams.get("fields"), "user_id,username");
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  }
  if (url.hostname === "supabase.example.test" && url.pathname.endsWith("/instagram_connections")) {
    if (storageFailure) {
      return Response.json({ message: "synthetic private storage detail", code: "synthetic private storage code" }, { status: 400 });
    }
    savedConnection = JSON.parse(options.body);
    return new Response(JSON.stringify([savedConnection]), { status: 201 });
  }
  throw new Error(`Unexpected mocked fetch: ${options.method || "GET"} ${url.origin}${url.pathname}`);
};

async function verifyStagingIsolation() {
  const isolatedApi = "https://teviq-support-ai-staging.onrender.com";
  const isolatedDashboard = "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app";
  const isolatedDatabase = "https://supabase.example.test";
  Object.assign(process.env, {
    NODE_ENV: "staging", ISOLATED_TEST_BACKEND_URL: isolatedApi, ISOLATED_TEST_DASHBOARD_URL: isolatedDashboard,
    SUPABASE_URL: isolatedDatabase, ISOLATED_TEST_SUPABASE_URL: isolatedDatabase,
    PRODUCTION_SUPABASE_URL: "https://apiqffvbwumuwgiutexr.supabase.co"
  });
  delete process.env.PUBLIC_API_URL;
  delete process.env.DASHBOARD_URL;
  delete process.env.INSTAGRAM_REDIRECT_URI;

  assert.equal(isInstagramOauthConfigured(), true);
  const { authorizationUrl } = await beginOauth({ brandId: "qa-instagram", clerkUserId: "user-1" });
  assert.equal(new URL(authorizationUrl).searchParams.get("redirect_uri"), `${isolatedApi}/api/instagram/oauth/callback`);
  const callback = async () => {
    const response = {};
    await oauthCallback({ query: {} }, {
      status(code) { response.status = code; return this; },
      json(body) { response.body = body; },
      redirect(code, location) { response.status = code; response.location = location; }
    });
    return response;
  };
  const cancelled = await callback();
  assert.equal(cancelled.status, 303);
  assert.equal(new URL(cancelled.location).origin, isolatedDashboard);

  const originalState = savedState;
  const originalExchanges = exchanges;
  for (const [variable, value] of [
    ["INSTAGRAM_REDIRECT_URI", "https://teviq-support-ai-backend.onrender.com/api/instagram/oauth/callback"],
    ["INSTAGRAM_REDIRECT_URI", `${isolatedApi}/api/instagram/oauth/callback?return=foreign`],
    ["PUBLIC_API_URL", "https://teviq-support-ai-backend.onrender.com"],
    ["DASHBOARD_URL", "https://dashboard.teviq.in"],
    ["ISOLATED_TEST_BACKEND_URL", "https://teviq-support-ai-backend.onrender.com"],
    ["ISOLATED_TEST_DASHBOARD_URL", "https://dashboard.teviq.in"],
    ["SUPABASE_URL", process.env.PRODUCTION_SUPABASE_URL]
  ]) {
    const prior = process.env[variable];
    process.env[variable] = value;
    assert.equal(isInstagramOauthConfigured(), false, variable);
    await assert.rejects(beginOauth({ brandId: "qa-instagram", clerkUserId: "user-1" }), { code: "instagram_oauth_not_configured" });
    await assert.rejects(completeOauth({ state: "ignored", code: "ignored" }), { code: "instagram_oauth_not_configured" });
    if (/DASHBOARD_URL$/.test(variable)) {
      assert.deepEqual(await callback(), { status: 503, body: { error: "instagram_oauth_not_configured" } });
    }
    if (prior === undefined) delete process.env[variable]; else process.env[variable] = prior;
  }
  assert.equal(savedState, originalState);
  assert.equal(exchanges, originalExchanges);
  console.log("PASS Instagram staging OAuth stays on isolated origins and rejects mismatched targets before state or token exchange.");
}

async function run() {
  try {
    const started = await beginOauth({ brandId: "teviq", clerkUserId: "user-1" });
    const authorizationUrl = new URL(started.authorizationUrl);
    assert.equal(authorizationUrl.origin, "https://www.instagram.com");
    assert.equal(authorizationUrl.pathname, "/oauth/authorize");
    assert.equal(authorizationUrl.searchParams.get("client_id"), "test-app-id");
    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), process.env.INSTAGRAM_REDIRECT_URI);
    assert.deepEqual(authorizationUrl.searchParams.get("scope").split(","), REQUIRED_SCOPES);
    assert.ok(savedState.state_hash);
    assert.notEqual(savedState.state_hash, authorizationUrl.searchParams.get("state"));

    const result = await completeOauth({ state: authorizationUrl.searchParams.get("state"), code: "test-code" });
    assert.equal(result.connection.username, "helloteviq");
    assert.equal(result.connection.instagramUserId, "ig-user-789");
    assert.equal(result.connection.status, "active");
    assert.equal(savedConnection.brand_id, "teviq");
    assert.notEqual(savedConnection.access_token_encrypted, "long-lived-token");
    assert.ok(savedConnection.token_expires_at);
    assert.deepEqual(savedConnection.scopes, REQUIRED_SCOPES);
    storageFailure = true;
    await assert.rejects(getConnectionByBrandId("teviq"), {
      message: "The Instagram connection could not be accessed.", code: "instagram_storage_error", statusCode: 400
    });
    storageFailure = false;

    const nextQuery = async () => {
      const started = await beginOauth({ brandId: "teviq", clerkUserId: "user-1" });
      return { state: new URL(started.authorizationUrl).searchParams.get("state"), code: "test-code" };
    };
    rejectedExchange = true;
    const expectedProviderError = { message: "Instagram code exchange failed.", code: "instagram_code_exchange_failed" };
    await assert.rejects(completeOauth(await nextQuery()), expectedProviderError);
    const originalError = console.error;
    const logs = [];
    console.error = (...fields) => logs.push(fields);
    try {
      await oauthCallback({ query: await nextQuery() }, {
        redirect(status, location) {
          assert.equal(status, 303);
          assert.equal(new URL(location).searchParams.get("code"), expectedProviderError.code);
        }
      });
      assert.deepEqual(logs, [["[instagram-oauth] Callback failed."]]);
    } finally {
      console.error = originalError;
      rejectedExchange = false;
    }
    for (const expectedUsername of ["@HELLOTEVIQ", "another.account"]) {
      const started = await beginOauth({ brandId: "teviq", clerkUserId: "user-1", expectedUsername });
      assert.equal(savedState.expected_username, expectedUsername.replace("@", "").toLowerCase());
      responses.push({ access_token: "short-lived-token", user_id: "ig-user-789" },
        { access_token: "long-lived-token", expires_in: 5184000 },
        { user_id: "ig-user-789", username: "helloteviq" });
      const priorConnection = savedConnection;
      const completion = completeOauth({ state: new URL(started.authorizationUrl).searchParams.get("state"), code: "test-code" });
      if (expectedUsername === "another.account") {
        await assert.rejects(completion, { code: "instagram_account_mismatch" });
        assert.equal(savedConnection, priorConnection, "Wrong account must not replace the existing connection.");
      } else {
        assert.equal((await completion).connection.username, "helloteviq");
      }
    }
    const priorState = savedState;
    await assert.rejects(beginOauth({ brandId: "teviq", clerkUserId: "user-1", expectedUsername: "bad/username" }), { code: "instagram_invalid_username" });
    assert.equal(savedState, priorState);
    console.log("PASS expected username validation, normalization, matching, and mismatch preservation.");
    const exchangesBeforeOwnerCheck = exchanges;
    process.env.NODE_ENV = "test";
    process.env.WORKSPACE_TEAM_STAGING_ENABLED = "true";
    process.env.SUPABASE_URL = "http://127.0.0.1:54321";
    const restarted = await beginOauth({ brandId: "teviq", clerkUserId: "user-1" });
    await assert.rejects(completeOauth({
      state: new URL(restarted.authorizationUrl).searchParams.get("state"), code: "other-code"
    }), error => error.code === "workspace_access_denied");
    assert.equal(exchanges, exchangesBeforeOwnerCheck, "A former owner must be denied before exchange.");
    console.log("Instagram OAuth state, exchange, account identity, and encrypted persistence tests passed.");
    await verifyStagingIsolation();
  } finally {
    global.fetch = originalFetch;
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
