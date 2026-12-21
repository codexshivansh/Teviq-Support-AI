const assert = require("node:assert/strict");
const { checkStagingOwnerReadiness } = require("./check-staging-owner-readiness");
const { provisionStagingOwner } = require("./provision-staging-platform-owner");
const { provisionOfficialWorkspace } = require("./provision-staging-official-workspace");
const { bindStagingBusiness } = require("./bind-staging-verified-business");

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

async function verifyProvisioningGuards() {
  const calls = [];
  const input = {
    env: { ...env, DATABASE_URL: "postgresql://postgres:fixture@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres" },
    ownerId, primaryEmail, verifiedBy: "verified-operator", approvalRef: "TEVIQ-G2-01-fixture",
    caFile: __filename,
    preflight: async ({ ownerId: subject, primaryEmail: email }) => {
      assert.equal(subject, ownerId);
      assert.equal(email, primaryEmail);
      calls.push("preflight");
      return { mfaEnrolled: true };
    },
    run: (command, args, options) => {
      assert.equal(command, "psql");
      assert.ok(args.includes("ON_ERROR_STOP=1"));
      assert.equal(options.env.PGSSLROOTCERT, __filename);
      assert.equal(options.env.PGSSLMODE, "verify-full");
      assert.equal(options.env.TEVIQ_BOOTSTRAP_OWNER, ownerId);
      assert.equal(options.env.TEVIQ_BOOTSTRAP_VERIFIER, "verified-operator");
      assert.equal(options.env.TEVIQ_BOOTSTRAP_APPROVAL, "TEVIQ-G2-01-fixture");
      assert.ok(!options.input.includes(primaryEmail));
      assert.ok(!options.input.includes(ownerId));
      calls.push(options.input.trimEnd().split("\n").at(-1));
      return { status: 0, stdout: "inserted\n" };
    }
  };
  assert.equal(await provisionStagingOwner(input), "rehearsal-rolled-back");
  assert.equal(await provisionStagingOwner({ ...input, apply: true }), "provisioned");
  assert.deepEqual(calls, ["preflight", "rollback;", "preflight", "commit;"]);
  const mustNotWrite = () => assert.fail("Must reject before running psql.");
  await assert.rejects(provisionStagingOwner({ ...input, approvalRef: "", run: mustNotWrite }), /ownership approval reference/);
  await assert.rejects(provisionStagingOwner({ ...input, caFile: "", run: mustNotWrite }), /root certificate/);
  await assert.rejects(provisionStagingOwner({ ...input, env: { ...input.env,
    DATABASE_URL: "postgresql://postgres:fixture@db.differentproject.supabase.co/postgres"
  }, run: mustNotWrite }), /isolated staging project/);
  await assert.rejects(provisionStagingOwner({ ...input, preflight: async () => ({ mfaEnrolled: false }),
    run: mustNotWrite }), /enroll MFA/);
  await assert.rejects(provisionStagingOwner({ ...input, run: () => ({ status: 2,
    stdout: "inserted\n", stderr: "internal credential detail" }) }), /could not be confirmed/);
  await assert.rejects(provisionStagingOwner({ ...input, run: () => ({ status: 0,
    stdout: "platform-membership-exists\n" }) }), /protected transfer process/);
  assert.equal(await provisionStagingOwner({ ...input, run: () => ({ status: 0,
    stdout: "already-provisioned\n" }) }), "already-provisioned");
}

async function verifyOfficialWorkspaceGuards() {
  const calls = [];
  const input = {
    env: { ...env, DATABASE_URL: "postgresql://postgres:fixture@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres" },
    ownerId, primaryEmail, approvalRef: "TEVIQ-G2-02-fixture", caFile: __filename,
    preflight: async ({ ownerId: subject, primaryEmail: email }) => {
      assert.equal(subject, ownerId);
      assert.equal(email, primaryEmail);
      calls.push("preflight");
      return { mfaEnrolled: true };
    },
    run: (command, args, options) => {
      assert.equal(command, "psql");
      assert.ok(args.includes("ON_ERROR_STOP=1"));
      assert.equal(options.env.PGSSLMODE, "verify-full");
      assert.equal(options.env.PGSSLROOTCERT, __filename);
      assert.equal(options.env.TEVIQ_BOOTSTRAP_OWNER, ownerId);
      assert.match(options.input, /insert into public\.brands/);
      assert.match(options.input, /select :'owner_id', id, 'system:official-teviq-staging' from created_workspace/);
      assert.doesNotMatch(options.input, /platform_team_members|insert into public\.ai_trial_limits/);
      assert.ok(!options.input.includes(primaryEmail));
      calls.push(options.input.trimEnd().split("\n").at(-1));
      return { status: 0, stdout: "teviq\n" };
    }
  };
  assert.equal(await provisionOfficialWorkspace(input), "rehearsal-rolled-back");
  assert.equal(await provisionOfficialWorkspace({ ...input, apply: true }), "provisioned");
  assert.deepEqual(calls, ["preflight", "rollback;", "preflight", "commit;"]);
  const skipDatabase = () => assert.fail("The operator must reject the input before running psql.");
  await assert.rejects(provisionOfficialWorkspace({ ...input, approvalRef: "", run: skipDatabase }), /ownership approval reference/);
  await assert.rejects(provisionOfficialWorkspace({ ...input, preflight: async () => ({ mfaEnrolled: false }),
    run: skipDatabase }), /enroll MFA/);
  const outcome = value => ({ ...input, run: () => ({ status: 0, stdout: value }) });
  await assert.rejects(provisionOfficialWorkspace(outcome("workspace-conflict")), /different ownership or is inactive/);
  await assert.rejects(provisionOfficialWorkspace(outcome("operator-provisioner-conflict")), /reserved official staging provisioner/);
  await assert.rejects(provisionOfficialWorkspace(outcome("orphaned-workspace-data")), /preexisting data/);
  assert.equal(await provisionOfficialWorkspace(outcome("already-provisioned")), "already-provisioned");
}

async function verifyBusinessBindingGuards() {
  const statements = [];
  const input = {
    env: { ...env, DATABASE_URL: "postgresql://postgres:fixture@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres" },
    operatorId: ownerId, primaryEmail, caFile: __filename,
    brand: "teviq-billing-qa-a9c5e7310001", workspaceOwnerId: "user_CustomerFixture",
    businessId: "a6eb8c39-9249-4f0e-82cd-aed25d78f180", approvalRef: "teviq-fixture-approval",
    preflight: async ({ ownerId: subject, primaryEmail: email }) => {
      assert.equal(subject, ownerId);
      assert.equal(email, primaryEmail);
      return { mfaEnrolled: true };
    },
    run: (command, args, options) => {
      assert.equal(command, "psql");
      assert.ok(args.includes("ON_ERROR_STOP=1"));
      assert.equal(options.env.PGSSLMODE, "verify-full");
      assert.equal(options.env.TEVIQ_BOOTSTRAP_OWNER, input.operatorId);
      assert.equal(options.env.TEVIQ_BUSINESS_WORKSPACE_OWNER, input.workspaceOwnerId);
      assert.equal(options.env.TEVIQ_VERIFIED_BUSINESS, input.businessId);
      assert.equal(options.env.TEVIQ_BUSINESS_APPROVAL, input.approvalRef);
      assert.ok(!options.input.includes(primaryEmail));
      statements.push(options.input.trimEnd().split("\n").at(-1));
      return { status: 0, stdout: "bound\n" };
    }
  };
  assert.equal(await bindStagingBusiness(input), "rehearsal_rolled_back");
  assert.equal(await bindStagingBusiness({ ...input, apply: true }), "bound");
  assert.deepEqual(statements, ["rollback;", "commit;"]);
  const skipDatabase = () => assert.fail("This binding must fail before running psql.");
  await assert.rejects(bindStagingBusiness({ ...input, brand: "teviq", run: skipDatabase }), /approved QA workspace/);
  await assert.rejects(bindStagingBusiness({ ...input, approvalRef: primaryEmail, run: skipDatabase }), /opaque approval/);
  await assert.rejects(bindStagingBusiness({ ...input, preflight: async () => ({ mfaEnrolled: false }),
    run: skipDatabase }), /enroll MFA/);
  await assert.rejects(bindStagingBusiness({ ...input, run: () => ({ status: 0, stdout: "approval_conflict" }) }),
    /recorded for a different workspace/);
  assert.equal(await bindStagingBusiness({ ...input, run: () => ({ status: 0, stdout: "already_bound" }) }), "already_bound");
}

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
  await verifyProvisioningGuards();
  await verifyOfficialWorkspaceGuards();
  await verifyBusinessBindingGuards();
  console.log("PASS staging Platform Owner and official Workspace Owner guards, rehearsal, exact retry and approved apply.");
  console.log("PASS staging owner readiness validates exact verified primary email, MFA, workspace claim and isolation through read-only calls.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
