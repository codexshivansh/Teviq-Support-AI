// Preview, synchronize or verify only the Team FAQ release dataset in isolated staging.
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { parse } = require("dotenv");
const { createClient } = require("@supabase/supabase-js");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { syncFaqs } = require("./lib/sync-faqs");
const { verifyTeamFaqRetrieval } = require("./lib/verify-team-faq-retrieval");
const desired = require("../data/knowledge/teviq-team-faqs.json");

const brandId = "teviq";
const isolatedOrigin = "https://eqhuiejxacgjmgrbubgw.supabase.co";

async function main(args) {
  const { values } = require("node:util").parseArgs({
    args,
    options: {
      apply: { type: "boolean" },
      verify: { type: "boolean" },
      "owner-user-id": { type: "string" },
      "backup-dir": { type: "string" }
    }
  });
  const ownerId = values["owner-user-id"];
  if (values.apply && values.verify) throw new Error("Run --apply and the read-only --verify separately.");
  if ((values.apply || values.verify || ownerId !== undefined) && !/^user_[A-Za-z0-9]+$/.test(ownerId || "")) {
    throw new Error("Supply the verified Clerk owner subject using --owner-user-id.");
  }
  if (values.apply && !values["backup-dir"]) {
    throw new Error("Supply an absolute private --backup-dir before applying the FAQ batch.");
  }

  // Read the explicit staging file rather than inheriting a general-purpose .env.
  const env = parse(readFileSync(resolve(__dirname, "../.env.staging")));
  if (!isBillingTestDatabaseConfigured(env) || new URL(env.SUPABASE_URL).origin !== isolatedOrigin ||
      !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("The isolated Teviq staging database and its service credential are required.");
  }
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const [workspace, claim] = await Promise.all([
    client.from("brands").select("id").eq("id", brandId).eq("is_active", true).maybeSingle(),
    client.from("client_workspace_owners").select("owner_user_id").eq("brand_id", brandId).maybeSingle()
  ]);
  if (workspace.error || claim.error) throw new Error("Could not verify the isolated Teviq workspace and ownership claim.");
  if (!workspace.data) throw new Error("The isolated database has no active official Teviq workspace.");
  if (!claim.data?.owner_user_id) throw new Error("The official Teviq staging workspace has no verified owner claim.");
  if (ownerId && claim.data.owner_user_id !== ownerId) {
    throw new Error("The supplied Clerk subject does not match the official staging workspace owner.");
  }

  process.env.SUPABASE_URL = env.SUPABASE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY = env.SUPABASE_SERVICE_ROLE_KEY;
  if (values.verify) {
    console.log(JSON.stringify(await verifyTeamFaqRetrieval({ brandId }), null, 2));
    return;
  }
  const service = require("../knowledge/structuredKnowledge.service");
  const result = await syncFaqs({
    brandId,
    desired,
    service,
    publishBatch: plan => service.publishFaqRelease({ brandId, actorId: ownerId, plan }),
    verifyPublication: () => verifyTeamFaqRetrieval({ brandId }),
    apply: values.apply,
    backupDir: values["backup-dir"]
  });
  console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch(error => {
  console.error("[stage-teviq-team-faqs]", error.message);
  process.exitCode = 1;
});
