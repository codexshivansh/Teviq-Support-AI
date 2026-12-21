const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { parseArgs } = require("node:util");
const { parse } = require("dotenv");
const { stagingConnection } = require("./test-staging-team-sql");

const outcomes = ["delivered", "bounced"];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const receiptId = /^[A-Za-z0-9_-]{6,128}$/;
const ownerId = /^user_[A-Za-z0-9]+$/;

function parseOptions(args) {
  const { values } = parseArgs({ args, options: {
    action: { type: "string", default: "inspect" }, run: { type: "string" },
    outcome: { type: "string" }, "ca-file": { type: "string" }, "env-file": { type: "string" },
    "owner-id": { type: "string" }, "invite-id": { type: "string" },
    "provider-id": { type: "string" }, "receipt-id": { type: "string" }, revoked: { type: "boolean" }
  } });
  const { action, run, outcome, revoked } = values;
  const ids = { invite: values["invite-id"], provider: values["provider-id"], receipt: values["receipt-id"] };
  const hasVerificationOptions = Object.values(ids).some(id => id !== undefined) || revoked !== undefined;
  if (!/^[a-f0-9]{12}$/.test(run || "") || !["plan", "inspect", "verify"].includes(action)) {
    throw new Error("Supply plan, inspect or verify and a fresh 12-character lowercase hexadecimal run ID.");
  }
  const recipients = Object.fromEntries(outcomes.map(result => [result, `${result}+teviq-platform-invite-${run}@resend.dev`]));
  if (action === "plan" && Object.keys(values).every(name => ["action", "run"].includes(name))) {
    return { action, run, recipients };
  }
  if (action === "plan" || !outcomes.includes(outcome) || !values["ca-file"] || !ownerId.test(values["owner-id"] || "")) {
    throw new Error("Inspect and verify require an outcome, trusted CA file and approved staging Platform Owner ID.");
  }
  if (action === "inspect" ? hasVerificationOptions :
    (!uuid.test(ids.invite || "") || !uuid.test(ids.provider || "") ||
     (ids.receipt !== undefined && !receiptId.test(ids.receipt)))) {
    throw new Error("Verify requires the exact invite and provider IDs. Pin the receipt ID when checking a replay.");
  }
  return {
    action, run, outcome, owner: values["owner-id"], ids, revoked, recipient: recipients[outcome],
    caFile: resolve(values["ca-file"]), envFile: resolve(values["env-file"] || join(__dirname, "../.env.staging"))
  };
}

// Read the outbox, exact provider receipt and canonical review in one database snapshot.
// Retain replaced/foreign invite candidates in the result so an ambiguous run fails closed.
const readEvidenceSql = `begin read only;
set local statement_timeout = '10s';
set local lock_timeout = '3s';
select jsonb_build_object(
  'ownerActive', public.platform_team_role(:'approved_owner') = 'platform_owner',
  'invitations', coalesce((
    select jsonb_agg(details) from (
      select jsonb_build_object(
        'inviteId', i.id, 'approvedActor', i.invited_by = :'approved_owner',
        'syntheticRole', i.role = 'support_staff' and i.delegation_id is null and i.replaces_id is null,
        'accepted', i.accepted_at is not null, 'revoked', i.revoked_at is not null,
        'state', o.state, 'attempts', o.attempts, 'ciphertextPresent', o.encrypted_code is not null,
        'leased', o.lease is not null or o.lease_until is not null, 'providerId', o.provider_id,
        'receiptCount', r.count, 'receiptId', r.webhook_id, 'receiptOutcome', r.delivery_type,
        'receiptAt', r.occurred_at,
        'review', public.invitation_email_delivery_review('platform', null, i.id)
      ) details
      from public.platform_team_invitations i
      left join public.platform_invitation_email_outbox o on o.invitation_id = i.id
      cross join lateral (
        select count(*) as count, min(e.webhook_id) as webhook_id,
               min(e.delivery_type) as delivery_type, min(e.occurred_at) as occurred_at
        from public.invitation_email_delivery_events e
        where e.invitation_kind = 'platform' and e.provider_email_id = o.provider_id
          and e.recipient = i.invitee_email
      ) r
      where i.invitee_email = :'recipient'
      order by i.id limit 2
    ) matches
  ), '[]'::jsonb)
);
rollback;
`;

function readEvidence(options, env, execute = spawnSync) {
  const connection = { ...stagingConnection(env), PGSSLMODE: "verify-full", PGSSLROOTCERT: options.caFile,
    PGOPTIONS: "-c default_transaction_read_only=on" };
  const result = execute("psql", ["-XqwAt", "-v", "ON_ERROR_STOP=1", "-v", "approved_owner=" + options.owner,
    "-v", "recipient=" + options.recipient], { env: connection, input: readEvidenceSql, encoding: "utf8", timeout: 25000 });
  if (result.status !== 0) throw new Error("The isolated Platform invitation evidence read did not complete.");
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("The isolated Platform invitation evidence read did not return a valid record.");
  }
}

function reportEvidence(options, data) {
  if (data?.ownerActive !== true) throw new Error("The exact approved actor must be an active staging Platform Owner.");
  if (!Array.isArray(data.invitations) || data.invitations.length > 1) {
    throw new Error("The exact Platform invitation run is ambiguous. Use a fresh simulator run for new sends.");
  }
  const [row] = data.invitations;
  if (!row && options.action === "inspect") {
    return { run: options.run, recipient: options.recipient, invitation: null };
  }
  if (!row || row.approvedActor !== true || row.syntheticRole !== true || row.accepted !== false ||
      !uuid.test(row.inviteId || "") || typeof row.revoked !== "boolean" ||
      !["queued", "accepted", "needs_review"].includes(row.state) ||
      !Number.isSafeInteger(row.attempts) || row.attempts < 0 || !Number.isSafeInteger(row.receiptCount) || row.receiptCount < 0 ||
      typeof row.ciphertextPresent !== "boolean" || typeof row.leased !== "boolean" ||
      (row.providerId !== null && !uuid.test(row.providerId)) || (row.receiptId !== null && !receiptId.test(row.receiptId))) {
    throw new Error("No matching direct, unaccepted Platform Support Staff email invitation was found for this run.");
  }
  const onlyReceipt = row.receiptCount === 1;
  const outcome = onlyReceipt && outcomes.includes(row.receiptOutcome) ? row.receiptOutcome : null;
  const deliveryAt = onlyReceipt && typeof row.receiptAt === "string" && Number.isFinite(Date.parse(row.receiptAt)) ?
    row.receiptAt : null;
  if (options.action === "verify") {
    const review = row.review;
    if (row.inviteId !== options.ids.invite || row.providerId !== options.ids.provider ||
        (options.ids.receipt !== undefined && row.receiptId !== options.ids.receipt) || (options.revoked && !row.revoked)) {
      throw new Error("The recorded invitation, provider message, receipt or revocation does not match the verification scope.");
    }
    if (row.state !== "accepted" || row.attempts !== 1 || row.ciphertextPresent || row.leased ||
        !row.receiptId || outcome !== options.outcome || !deliveryAt ||
        review?.eventId !== row.inviteId || review.state !== row.state || review.attempts !== row.attempts ||
        review.deliveryStatus !== outcome || review.deliveryAt !== deliveryAt) {
      throw new Error("Expected one accepted send, one matching signed outcome and cleared ciphertext and lease.");
    }
  }
  return {
    run: options.run, recipient: options.recipient, invitationId: row.inviteId, state: row.state, attempts: row.attempts,
    providerId: row.providerId, receiptCount: row.receiptCount, receiptId: onlyReceipt ? row.receiptId : null,
    outcome, deliveryAt,
    revoked: row.revoked, ciphertextPresent: row.ciphertextPresent, leased: row.leased
  };
}

function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.action === "plan") {
    console.log(JSON.stringify({ run: options.run, recipients: options.recipients }));
    return;
  }
  let env;
  try {
    env = parse(readFileSync(options.envFile));
  } catch {
    throw new Error("The staging environment file could not be read.");
  }
  console.log(JSON.stringify(reportEvidence(options, readEvidence(options, env))));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    // Validation errors above are sanitized. Do not surface connection strings,
    // CLI input, parser failures, database output or diagnostics on error.
    const message = error.code || error instanceof TypeError ? "Invalid arguments or staging configuration." : error.message;
    console.error("[staging-platform-invitation-email]", message);
    process.exitCode = 1;
  }
}

module.exports = { parseOptions, readEvidence, reportEvidence };
