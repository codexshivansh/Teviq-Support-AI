const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseArgs } = require("node:util");
const { parse } = require("dotenv");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingSupabase = "https://eqhuiejxacgjmgrbubgw.supabase.co";
const stagingClerkInstance = "ins_3FpCZAHvYPBc3Gjm4EY0qltvale";

async function checkStagingOwnerReadiness({ env, ownerId, primaryEmail, request = fetch }) {
  if (!/^user_[A-Za-z0-9]{1,195}$/.test(ownerId || "") || !/^[^\s@]+@[^\s@]+$/.test(primaryEmail || "")) {
    throw new Error("Supply the approved Clerk subject and primary email.");
  }
  if (!isBillingTestDatabaseConfigured(env) || new URL(env.SUPABASE_URL).origin !== stagingSupabase ||
      !env.SUPABASE_SERVICE_ROLE_KEY || !/^sk_test_[A-Za-z0-9]+$/.test(env.CLERK_SECRET_KEY || "")) {
    throw new Error("Expected the isolated Supabase and Clerk Development configuration.");
  }

  async function readJson(url, headers, label) {
    const response = await request(url, {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}.`);
    try {
      return await response.json();
    } catch {
      throw new Error(`${label} did not return valid JSON.`);
    }
  }

  const clerkHeaders = { authorization: `Bearer ${env.CLERK_SECRET_KEY}` };
  const instance = await readJson("https://api.clerk.com/v1/instance", clerkHeaders, "Clerk instance lookup");
  if (instance?.id !== stagingClerkInstance || instance.environment_type !== "development") {
    throw new Error("The Clerk key does not belong to the expected Development instance.");
  }
  const user = await readJson(`https://api.clerk.com/v1/users/${ownerId}`, clerkHeaders, "Clerk subject lookup");
  const primary = user?.email_addresses?.find(address => address.id === user.primary_email_address_id);
  if (user?.id !== ownerId || user.banned !== false || user.locked !== false ||
      primary?.verification?.status !== "verified" ||
      primary.email_address?.toLowerCase() !== primaryEmail.toLowerCase()) {
    throw new Error("The exact active Clerk subject and approved verified primary email could not be confirmed.");
  }
  if (typeof user.two_factor_enabled !== "boolean") throw new Error("Clerk MFA enrollment could not be confirmed.");

  const databaseHeaders = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`
  };
  const readWorkspaceRow = async (table, filters) => {
    const url = new URL(`/rest/v1/${table}`, stagingSupabase);
    url.search = new URLSearchParams({ ...filters, limit: "2" }).toString();
    const rows = await readJson(url.href, databaseHeaders, "Isolated ownership lookup");
    if (!Array.isArray(rows) || rows.length > 1) throw new Error("The isolated ownership result was ambiguous.");
    return rows[0] ?? null;
  };
  const [membership, workspace, claim] = await Promise.all([
    readWorkspaceRow("platform_team_members", { select: "role,status", user_id: `eq.${ownerId}` }),
    readWorkspaceRow("brands", { select: "id", id: "eq.teviq", is_active: "eq.true" }),
    readWorkspaceRow("client_workspace_owners", { select: "owner_user_id", brand_id: "eq.teviq" })
  ]);
  let officialWorkspace = "workspace-unavailable";
  if (workspace) {
    if (!claim) officialWorkspace = "owner-unclaimed";
    else if (claim.owner_user_id === ownerId) officialWorkspace = "owner-matches";
    else officialWorkspace = "different-owner";
  }
  return {
    verifiedPrimaryEmail: true,
    mfaEnrolled: user.two_factor_enabled,
    platformMembership: membership ? { role: membership.role, status: membership.status } : null,
    officialWorkspace
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    "owner-user-id": { type: "string" }, "primary-email": { type: "string" }
  } });
  const env = parse(readFileSync(join(__dirname, "../.env.staging")));
  const result = await checkStagingOwnerReadiness({
    env, ownerId: values["owner-user-id"], primaryEmail: values["primary-email"]
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.mfaEnrolled) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error("[check-staging-owner-readiness]", error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkStagingOwnerReadiness };
