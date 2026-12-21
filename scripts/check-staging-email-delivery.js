const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseArgs } = require("node:util");
const { parse } = require("dotenv");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingSupabase = "https://eqhuiejxacgjmgrbubgw.supabase.co";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function checkStagingEmailDelivery({ env, kind, brandId, eventId, expected, request = fetch }) {
  const platform = kind === "platform-invitation";
  const invitation = platform || kind === "workspace-invitation";
  const validScope = platform ? brandId == null : /^[a-z0-9_-]{1,200}$/.test(brandId || "") && brandId !== "teviq";
  if (!(invitation || ["member", "wallet"].includes(kind)) || !validScope ||
      !uuid.test(eventId || "") || !["delivered", "bounced"].includes(expected)) {
    throw new Error("Supply the email kind, exact QA workspace (except Platform invites), event ID and expected delivered or bounced outcome.");
  }
  if (!isBillingTestDatabaseConfigured(env) || new URL(env.SUPABASE_URL).origin !== stagingSupabase ||
      !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("The isolated Teviq staging database is required.");
  }

  const id = eventId.toLowerCase();
  const review = { p_brand: brandId ?? null, p_event: id };
  let rpc = "workspace_member_email_delivery_review";
  let args = review;
  if (invitation) {
    rpc = "invitation_email_delivery_review";
    args = { ...review, p_kind: platform ? "platform" : "workspace" };
  } else if (kind === "wallet") {
    rpc = "wallet_alert_delivery_review";
    args = { p_brand: brandId };
  }
  const response = await request(`${stagingSupabase}/rest/v1/rpc/${rpc}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "content-type": "application/json" },
    body: JSON.stringify(args)
  });
  if (!response.ok) throw new Error(`Staging delivery review returned HTTP ${response.status}.`);
  const data = await response.json().catch(() => { throw new Error("Staging delivery review returned invalid JSON."); });

  let row = data;
  const wallet = kind === "wallet";
  if (wallet) {
    if (!Array.isArray(data?.alerts)) throw new Error("Staging wallet review returned an invalid result.");
    row = data.alerts.find(alert => alert?.id === id);
  }
  if (!row || (!wallet && row.eventId !== id)) {
    throw new Error("No delivery record matched the exact QA scope and event.");
  }
  const state = wallet ? row.status : row.state;
  const attempts = wallet ? row.attempt_count : row.attempts;
  const deliveryStatus = wallet ? row.delivery_status : row.deliveryStatus;
  const deliveryAt = wallet ? row.delivery_at : row.deliveryAt;
  if (state !== "accepted" || !Number.isSafeInteger(attempts) || attempts < 1) {
    throw new Error("Provider acceptance has not been verified for the requested event.");
  }
  if ((wallet ? row.delivery_conflict : row.deliveryConflict) === true) {
    throw new Error("Conflicting provider receipts leave delivery unresolved for the requested event.");
  }
  if (deliveryStatus !== expected || typeof deliveryAt !== "string" || !Number.isFinite(Date.parse(deliveryAt))) {
    throw new Error(`The expected ${expected} receipt has not been verified for the requested event.`);
  }
  return { kind, eventId: id, state, attempts, deliveryStatus, deliveryAt };
}

async function main() {
  const { values } = parseArgs({ options: {
    kind: { type: "string" }, "workspace-id": { type: "string" }, "event-id": { type: "string" },
    expected: { type: "string" }
  } });
  const env = parse(readFileSync(join(__dirname, "../.env.staging")));
  const result = await checkStagingEmailDelivery({
    env, kind: values.kind, brandId: values["workspace-id"], eventId: values["event-id"], expected: values.expected
  });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch(error => {
    console.error("[check-staging-email-delivery]", error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkStagingEmailDelivery };
