const assert = require("node:assert/strict");
const { checkStagingOwnerReadiness } = require("./check-staging-owner-readiness");

const ownerId = "user_OwnerReadinessFixture";
const primaryEmail = "owner@example.invalid";
const staging = "https://eqhuiejxacgjmgrbubgw.supabase.co";
const env = {
  SUPABASE_URL: staging,
  ISOLATED_TEST_SUPABASE_URL: staging,
  PRODUCTION_SUPABASE_URL: "https://production.example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "fixture",
  CLERK_SECRET_KEY: "sk_test_Fixture"
};
const instance = { id: "ins_3FpCZAHvYPBc3Gjm4EY0qltvale", environment_type: "development" };
const owner = {
  id: ownerId, banned: false, locked: false, two_factor_enabled: true, primary_email_address_id: "primary",
  email_addresses: [
    { id: "primary", email_address: primaryEmail, verification: { status: "verified" } },
    { id: "secondary", email_address: "other@example.invalid", verification: { status: "verified" } }
  ]
};

function fixture({ user = owner, clerk = instance, workspace = [], claim = [], membership = [] } = {}) {
  const requests = [];
  return { requests, request: async (input, options) => {
    const url = new URL(input);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    requests.push(url.pathname);
    if (url.origin === "https://api.clerk.com") {
      assert.equal(options.headers.authorization, "Bearer sk_test_Fixture");
      if (url.pathname === "/v1/instance") return Response.json(clerk);
      assert.equal(url.pathname, `/v1/users/${ownerId}`);
      return Response.json(user);
    }
    assert.equal(url.origin, staging);
    assert.equal(options.headers.apikey, "fixture");
    if (url.pathname === "/rest/v1/platform_team_members") {
      assert.equal(url.searchParams.get("user_id"), `eq.${ownerId}`);
      return Response.json(membership);
    }
    if (url.pathname === "/rest/v1/brands") {
      assert.equal(url.searchParams.get("id"), "eq.teviq");
      assert.equal(url.searchParams.get("is_active"), "eq.true");
      return Response.json(workspace);
    }
    assert.equal(url.pathname, "/rest/v1/client_workspace_owners");
    assert.equal(url.searchParams.get("brand_id"), "eq.teviq");
    return Response.json(claim);
  } };
}

const run = (provider, options = {}) => checkStagingOwnerReadiness({
  env, ownerId, primaryEmail, request: provider.request, ...options
});

async function main() {
  const ready = fixture({ workspace: [{ id: "teviq" }], claim: [{ owner_user_id: ownerId }],
    membership: [{ role: "platform_owner", status: "active" }] });
  assert.deepEqual(await run(ready), { verifiedPrimaryEmail: true, mfaEnrolled: true,
    platformMembership: { role: "platform_owner", status: "active" }, officialWorkspace: "owner-matches" });
  assert.deepEqual(await run(fixture({ user: { ...owner, two_factor_enabled: false } })), {
    verifiedPrimaryEmail: true, mfaEnrolled: false, platformMembership: null, officialWorkspace: "workspace-unavailable"
  });
  const otherOwner = await run(fixture({ workspace: [{ id: "teviq" }],
    claim: [{ owner_user_id: "user_OtherFixture" }] }));
  assert.equal(otherOwner.officialWorkspace, "different-owner");
  assert.equal((await run(fixture({ workspace: [{ id: "teviq" }] }))).officialWorkspace, "owner-unclaimed");
  const wrongInstance = fixture({ clerk: { ...instance, id: "ins_WrongInstance" } });
  await assert.rejects(run(wrongInstance), /expected Development instance/);
  assert.deepEqual(wrongInstance.requests, ["/v1/instance"]);
  const wrongEmail = fixture();
  await assert.rejects(run(wrongEmail, { primaryEmail: "other@example.invalid" }), /verified primary email could not be confirmed/);
  assert.equal(wrongEmail.requests.length, 2);
  const unverified = fixture({ user: { ...owner, email_addresses: [
    { id: "primary", email_address: primaryEmail, verification: { status: "unverified" } }
  ] } });
  await assert.rejects(run(unverified), /verified primary email could not be confirmed/);
  assert.equal(unverified.requests.length, 2);
  const locked = fixture({ user: { ...owner, locked: true } });
  await assert.rejects(run(locked), /exact active Clerk subject/);
  assert.equal(locked.requests.length, 2);
  const wrongEnvironment = fixture();
  await assert.rejects(run(wrongEnvironment, { env: { ...env, CLERK_SECRET_KEY: "sk_live_Fixture" } }), /isolated Supabase/);
  assert.deepEqual(wrongEnvironment.requests, []);
  console.log("PASS staging owner readiness validates exact verified primary email, MFA, workspace claim and isolation through read-only calls.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
