const { createHash, randomBytes } = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const { getClerkClient } = require("../services/clerkMetadata.service");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const { plans } = require("../services/billingCatalog.service");
const { createAssistantSettingsHandler, assistantSettingsAuditEvents, workspaceIdPattern } =
  require("../controllers/assistantSettings.controller");
const invitationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const activityKinds = new Set([
  "member", "invitation", "invite-created", "invite-ended", "transfer-created", "transfer-ended", "downgrade-scheduled"
]);

function isActivityEventId(value) {
  if (typeof value !== "string") return false;
  const [kind, id, extra] = value.split(":");
  return extra === undefined && activityKinds.has(kind) && invitationIdPattern.test(id || "");
}

const inviteRoles = new Set(["admin", "manager", "agent", "viewer"]);
const reservationErrors = new Set([
  "team_paid_cycle_required", "team_invitation_exists", "team_seat_limit_reached", "team_custom_permissions_unavailable"
]);

const { isBillingTestDatabaseConfigured, workspaceTransferEnabled } = require("../config/env");
const { requireWorkspaceTransferSession } = require("../middleware/workspaceTransferSession.middleware");
const { workspaceInvitationEmailConfig, encryptInvitationCode } = require("../services/workspaceInvitationEmail.service");

function createWorkspaceTeamRouter({
  env = process.env,
  connect = createClient,
  loadTransferSession,
  getClerkUser = (userId) => getClerkClient().users.getUser(userId)
} = {}) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (env.NODE_ENV === "production" || env.WORKSPACE_TEAM_STAGING_ENABLED !== "true") {
      return res.status(404).json({ error: "not_found" });
    }
    if (req.auth?.sessionType !== "clerk" || !req.auth.userId) {
      return res.status(403).json({ error: "workspace_access_denied" });
    }
    if (!isBillingTestDatabaseConfigured(env, { allowLoopback: true }) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }

    return next();
  });

  router.get("/", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_workspace_team_access", {
        p_user_id: req.auth.userId
      });
      if (error || !Array.isArray(data)) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      return res.json({ workspaces: data });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/activity-analytics", async (req, res) => {
    const { brandId } = req.params;
    const { after } = req.query;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId)
        || (after !== undefined && (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(after)))) {
      return res.status(400).json({ error: "invalid_team_analytics_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      if (req.query.view === "access") {
        const { data: allowed, error } = await db.rpc("workspace_team_activity_analytics_allowed", {
          p_brand_id: brandId, p_actor: req.auth.userId
        });
        if (error || typeof allowed !== "boolean") return res.status(503).json({ error: "workspace_access_unavailable" });
        if (!allowed) return res.status(403).json({ error: "team_analytics_unavailable" });
        return res.status(204).end();
      }
      const { data, error } = await db.rpc("read_workspace_team_activity_analytics", {
        p_brand_id: brandId, p_actor: req.auth.userId, p_after_actor: after ?? null
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "team_analytics_unavailable" });
      if (!Array.isArray(data?.contributors) || typeof data.startAt !== "string" || typeof data.endAt !== "string") {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      return res.json({
        startAt: data.startAt, endAt: data.endAt, contributors: data.contributors,
        next: data.contributors.length === 50 ? data.contributors.at(-1).actorId : null
      });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/activity", async (req, res) => {
    const { after } = req.query;
    if (after !== undefined && !isActivityEventId(after)) {
      return res.status(400).json({ error: "invalid_activity_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("page_workspace_team_activity", {
        p_user_id: req.auth.userId, p_after: after ?? null
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (data === null) return res.status(404).json({ error: "activity_not_found" });
      if (!Array.isArray(data?.activity) || (data.next !== null && !isActivityEventId(data.next))) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      return res.json({ activity: data.activity, next: data.next });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.put("/activity/:eventId/read", async (req, res) => {
    const eventId = req.params.eventId;
    if (!isActivityEventId(eventId)) {
      return res.status(400).json({ error: "invalid_activity_id" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("mark_workspace_team_activity_read", {
        p_user_id: req.auth.userId, p_event_id: eventId
      });
      if (error || typeof data !== "boolean") {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (!data) return res.status(404).json({ error: "activity_not_found" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/members", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("workspace_team_roster", {
        p_user_id: req.auth.userId,
        p_brand_id: req.params.brandId
      });
      if (error) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (data === null) {
        return res.status(403).json({ error: "workspace_access_denied" });
      }
      if (typeof data?.ownerUserId !== "string" || !Array.isArray(data.members)) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      const paidEntitlements = data.paidEntitlements;
      const plan = paidEntitlements && plans.find(item => item.id === paidEntitlements.planVersion);
      if (plan) return res.json({ ...data, paidEntitlements: { ...paidEntitlements, planName: plan.name } });
      return res.json(data);
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  const teamMutationLimit = rateLimit({
    windowMs: 60_000,
    limit: 10,
    keyGenerator: (req) => req.auth.userId,
    standardHeaders: true,
    legacyHeaders: false
  });
  const assistantSettings = createAssistantSettingsHandler({
    env, connect, rpc: "customer_workspace_assistant_settings",
    deniedError: "workspace_access_denied", unavailableError: "workspace_access_unavailable"
  });
  router.get("/:brandId/assistant-settings", assistantSettings);
  const assistantSettingsMutationLimit = rateLimit({
    windowMs: 60_000,
    limit: 10,
    keyGenerator: req => req.auth.userId,
    standardHeaders: true,
    legacyHeaders: false
  });
  router.patch("/:brandId/assistant-settings", assistantSettingsMutationLimit, assistantSettings);
  router.get("/:brandId/assistant-settings/audit", async (req, res) => {
    const { brandId } = req.params;
    if (!workspaceIdPattern.test(brandId)) return res.status(400).json({ error: "invalid_workspace_id" });
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_customer_assistant_settings_audit", {
        p_actor: req.auth.userId, p_brand_id: brandId
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "workspace_access_denied" });
      const events = assistantSettingsAuditEvents(data);
      if (events === null) return res.status(503).json({ error: "workspace_access_unavailable" });
      return res.json({ events });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  const transferSession = requireWorkspaceTransferSession({ env, loadSession: loadTransferSession });
  router.get("/ownership-transfers", async (req, res) => {
    if (!workspaceTransferEnabled(env)) {
      return res.status(404).json({ error: "not_found" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_workspace_ownership_transfers", { p_actor: req.auth.userId });
      if (error || !Array.isArray(data)) return res.status(503).json({ error: "workspace_access_unavailable" });
      const scope = env.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND;
      return res.json(scope ? {
        transfers: data.filter(transfer => transfer.brand_id === scope), scopedBrandId: scope
      } : { transfers: data });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/ownership-transfers/billing-blockers", transferSession, teamMutationLimit, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("workspace_transfer_billing_blockers", {
        p_brand: req.params.brandId, p_actor: req.auth.userId
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "workspace_transfer_unavailable" });
      if (data.length > 0) return res.json({ blockers: data });
      const billing = require("../services/subscriptionBilling.service");
      const args = { p_brand: req.params.brandId, p_actor: req.auth.userId };
      const readSnapshot = () => billing.result(db.rpc("workspace_transfer_billing_snapshot", args));
      const snapshot = await readSnapshot();
      if (!snapshot) return res.json({ blockers: [] });
      const { verifyTransferMandateClosure } = require("../services/billingFinancialEvidence.service");
      const closed = await verifyTransferMandateClosure({
        subscription: snapshot.subscription, db, gateway: billing.dependencies().gateway, result: billing.result
      });
      const [latest, blockers] = await Promise.all([
        readSnapshot(), billing.result(db.rpc("workspace_transfer_billing_blockers", args))
      ]);
      if (blockers === null) return res.status(403).json({ error: "workspace_transfer_unavailable" });
      if (blockers.length > 0) return res.json({ blockers });
      if (latest?.fingerprint !== snapshot.fingerprint) {
        return res.json({ blockers: ["subscription_billing_state_changed"] });
      }
      return res.json({ blockers: closed ? [] : ["subscription_provider_closure_unverified"] });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.post("/:brandId/ownership-transfers", transferSession, teamMutationLimit, async (req, res) => {
    const { brandId } = req.params;
    const recipient = req.body?.recipientId;
    if (typeof recipient !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(recipient)) {
      return res.status(400).json({ error: "invalid_transfer_recipient" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("request_workspace_ownership_transfer", {
        p_brand: brandId, p_actor: req.auth.userId, p_recipient: recipient
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (!data) return res.status(403).json({ error: "workspace_transfer_unavailable" });
      return res.status(201).json({ requestId: data });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.post("/:brandId/ownership-transfers/:requestId/accept", transferSession, teamMutationLimit, async (req, res) => {
    const { brandId, requestId } = req.params;
    if (!invitationIdPattern.test(requestId)) {
      return res.status(400).json({ error: "invalid_transfer_request" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const billing = require("../services/subscriptionBilling.service");
      const target = { p_brand: brandId, p_actor: req.auth.userId, p_request: requestId };
      const context = await billing.result(db.rpc("workspace_transfer_acceptance_context", target));
      if (!context) return res.status(403).json({ error: "workspace_transfer_unavailable" });
      if (context.accepted === true) return res.json({ accepted: true });
      if (context.blocked !== false) return res.status(409).json({ error: "billing_handoff_required" });

      const checkedAt = new Date().toISOString();
      const snapshot = context.snapshot;
      if (snapshot) {
        const { verifyTransferMandateClosure } = require("../services/billingFinancialEvidence.service");
        const closed = await verifyTransferMandateClosure({
          subscription: snapshot.subscription, db, gateway: billing.dependencies().gateway, result: billing.result
        });
        if (!closed) return res.status(409).json({ error: "billing_handoff_required" });
      }
      const outcome = await billing.result(db.rpc("accept_workspace_ownership_transfer", {
        ...target,
        p_fingerprint: snapshot?.fingerprint ?? null,
        p_checked_at: snapshot ? checkedAt : null
      }));
      if (outcome === "accepted") return res.json({ accepted: true });
      if (["billing_handoff_required", "subscription_billing_state_changed", "wallet_alert_delivery_pending"].includes(outcome)) {
        return res.status(409).json({ error: outcome });
      }
      return res.status(403).json({ error: "workspace_transfer_unavailable" });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.delete("/:brandId/ownership-transfers/:requestId", transferSession, teamMutationLimit, async (req, res) => {
    const { brandId, requestId } = req.params;
    if (!invitationIdPattern.test(requestId)) {
      return res.status(400).json({ error: "invalid_transfer_request" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("cancel_workspace_ownership_transfer", {
        p_brand: brandId, p_actor: req.auth.userId, p_request: requestId
      });
      if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
      if (data !== true) return res.status(403).json({ error: "workspace_transfer_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  function changeMemberField(field, allowed, rpc) {
    return async (req, res) => {
      const value = req.body?.[field];
      if (!allowed.has(value)) {
        return res.status(400).json({ error: `invalid_member_${field}` });
      }
      try {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc(rpc, {
          p_brand_id: req.params.brandId,
          p_actor: req.auth.userId,
          p_member: req.params.memberId,
          [`p_${field}`]: value
        });
        if (error?.code === "PT409" && reservationErrors.has(error.message)) {
          return res.status(409).json({ error: error.message });
        }
        if (error || typeof data !== "boolean") {
          return res.status(503).json({ error: "workspace_access_unavailable" });
        }
        if (!data) {
          return res.status(403).json({ error: "workspace_access_denied" });
        }
        return res.status(204).end();
      } catch {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
    };
  }

  router.patch("/:brandId/members/:memberId/status", teamMutationLimit,
    changeMemberField("status", new Set(["active", "suspended", "removed"]), "change_workspace_team_member_status"));
  router.patch("/:brandId/members/:memberId/role", teamMutationLimit,
    changeMemberField("role", inviteRoles, "change_workspace_team_member_role"));

  router.put("/:brandId/members/:memberId/permissions/:permission", teamMutationLimit, async (req, res) => {
    const { brandId, memberId, permission } = req.params;
    const allowed = req.body?.allowed;
    if (!["analytics.read", "knowledge.read"].includes(permission) ||
        (allowed !== null && typeof allowed !== "boolean")) {
      return res.status(400).json({ error: "invalid_permission_override" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("set_workspace_team_read_override", {
        p_brand_id: brandId, p_actor: req.auth.userId, p_member: memberId,
        p_permission: permission, p_allowed: allowed
      });
      if (error?.code === "PT409" && error.message === "team_custom_permissions_unavailable") {
        return res.status(409).json({ error: error.message });
      }
      if (error || typeof data !== "boolean") {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (!data) return res.status(403).json({ error: "workspace_access_denied" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.put("/:brandId/downgrades/:replacementId/retention", teamMutationLimit, async (req, res) => {
    const { brandId, replacementId } = req.params;
    const memberIds = req.body?.memberIds;
    if (!invitationIdPattern.test(replacementId) || !Array.isArray(memberIds) || memberIds.length > 9
        || memberIds.some(id => typeof id !== "string" || !id.trim() || id.length > 200)) {
      return res.status(400).json({ error: "invalid_retention_selection" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("set_workspace_team_downgrade_retention", {
        p_brand_id: brandId, p_actor: req.auth.userId,
        p_replacement_id: replacementId, p_member_ids: memberIds
      });
      if (error || typeof data !== "boolean") {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (!data) return res.status(403).json({ error: "retention_selection_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/member-audit", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_workspace_team_member_audit", {
        p_user_id: req.auth.userId,
        p_brand_id: req.params.brandId
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (data === null) {
        return res.status(403).json({ error: "workspace_access_denied" });
      }
      return res.json({ events: data });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/invitations", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_workspace_team_pending_invitations", {
        p_user_id: req.auth.userId,
        p_brand_id: req.params.brandId
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (data === null) {
        return res.status(403).json({ error: "workspace_access_denied" });
      }
      const config = workspaceInvitationEmailConfig(env);
      return res.json({
        invitations: data,
        ...(config?.brand === req.params.brandId ? { emailTestRecipient: config.recipient } : {})
      });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.get("/:brandId/invitation-history", async (req, res) => {
    const { brandId } = req.params;
    const { before } = req.query;
    if (!workspaceIdPattern.test(brandId) ||
        (before !== undefined && (typeof before !== "string" || !invitationIdPattern.test(before)))) {
      return res.status(400).json({ error: "invalid_invitation_history_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_workspace_team_invitation_history", {
        p_actor: req.auth.userId, p_brand_id: brandId, p_before_id: before ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "workspace_access_denied" });
      const entries = data.slice(0, 50);
      return res.json({ entries, next: data.length > 50 ? entries.at(-1).id : null });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  function issueInvitation(replace = false) {
    return async (req, res) => {
      const { brandId, invitationId } = req.params;
      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      const role = req.body?.role;
      if (replace && !invitationIdPattern.test(invitationId)) {
        return res.status(400).json({ error: "invalid_invitation_id" });
      }
      if (!replace && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !inviteRoles.has(role))) {
        return res.status(400).json({ error: "invalid_invitation_details" });
      }

      const readOverrides = req.body?.readOverrides;
      if (readOverrides !== undefined && (replace || !readOverrides || typeof readOverrides !== "object" ||
          Array.isArray(readOverrides) || Object.entries(readOverrides).some(([permission, allowed]) =>
            !["knowledge.read", "analytics.read"].includes(permission) ||
            typeof allowed !== "boolean" || (allowed && role === "agent")))) {
        return res.status(400).json({ error: "invalid_permission_override" });
      }

      const delivery = req.body?.delivery ?? "manual";
      if (!["manual", "email"].includes(delivery)) {
        return res.status(400).json({ error: "invalid_invitation_delivery" });
      }
      const emailConfig = delivery === "email" ? workspaceInvitationEmailConfig(env) : null;
      if (delivery === "email" && (!emailConfig || emailConfig.brand !== brandId ||
          (!replace && email !== emailConfig.recipient))) {
        return res.status(503).json({ error: "invitation_email_unavailable" });
      }

      const token = randomBytes(32).toString("base64url");
      const params = {
        p_brand_id: brandId,
        p_actor: req.auth.userId,
        p_token_hash: createHash("sha256").update(token).digest("hex"),
        ...(replace ? { p_invitation_id: invitationId } : { p_email: email, p_role: role })
      };
      try {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        let rpc = replace ? "replace_workspace_team_invitation" : "reserve_workspace_team_invitation";
        let rpcParams = params;
        if (readOverrides && Object.keys(readOverrides).length) {
          rpc = "reserve_workspace_team_invitation_with_overrides";
          rpcParams = {
            ...params, p_read_overrides: readOverrides, p_test_recipient: emailConfig?.recipient ?? null,
            p_encrypted_code: emailConfig ? encryptInvitationCode(token, params.p_token_hash, emailConfig.key) : null
          };
        } else if (emailConfig) {
          rpc = "queue_workspace_team_invitation_email";
          rpcParams = {
            ...params, p_invitation_id: invitationId ?? null, p_email: replace ? null : email,
            p_role: replace ? null : role, p_test_recipient: emailConfig.recipient,
            p_encrypted_code: encryptInvitationCode(token, params.p_token_hash, emailConfig.key)
          };
        }
        const { data, error } = await db.rpc(rpc, rpcParams);
        if (error) {
          if (error.code === "PT429" && error.message === "team_invitation_rate_limited") {
            return res.status(429).json({ error: error.message });
          }
          if (error.code === "PT409" && reservationErrors.has(error.message)) {
            return res.status(409).json({ error: error.message });
          }
          return res.status(503).json({ error: "workspace_access_unavailable" });
        }
        if (typeof data !== "string" || !invitationIdPattern.test(data)) {
          return res.status(403).json({ error: "invitation_unavailable" });
        }
        return res.status(201).json(emailConfig
          ? { invitationId: data, delivery: "queued" } : { invitationId: data, token });
      } catch {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
    };
  }

  router.post("/:brandId/invitations", teamMutationLimit, issueInvitation());
  router.post("/:brandId/invitations/:invitationId/resend", teamMutationLimit, issueInvitation(true));

  router.delete("/:brandId/invitations/:invitationId", teamMutationLimit, async (req, res) => {
    const { brandId, invitationId } = req.params;
    if (!invitationIdPattern.test(invitationId)) {
      return res.status(400).json({ error: "invalid_invitation_id" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("revoke_workspace_team_invitation", {
        p_brand_id: brandId,
        p_actor: req.auth.userId,
        p_invitation_id: invitationId
      });
      if (error || typeof data !== "boolean") {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (!data) {
        return res.status(403).json({ error: "invitation_unavailable" });
      }
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  router.post("/invitations/accept", teamMutationLimit, async (req, res) => {
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return res.status(400).json({ error: "invalid_invitation_token" });
    }

    try {
      const user = await getClerkUser(req.auth.userId);
      const verifiedEmails = (user.emailAddresses || [])
        .filter((address) => address.verification?.status === "verified" && address.emailAddress)
        .map((address) => address.emailAddress.trim().toLowerCase());
      if (user.id !== req.auth.userId || user.banned || user.locked || verifiedEmails.length === 0) {
        return res.status(403).json({ error: "invitation_unavailable" });
      }

      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("accept_workspace_team_invitation", {
        p_token_hash: createHash("sha256").update(token).digest("hex"),
        p_user_id: req.auth.userId,
        p_verified_emails: verifiedEmails
      });
      if (error?.code === "PT409" && error.message === "team_invitation_permissions_unavailable") {
        return res.status(409).json({ error: error.message });
      }
      if (error) {
        return res.status(503).json({ error: "workspace_access_unavailable" });
      }
      if (typeof data !== "string" || !data) {
        return res.status(403).json({ error: "invitation_unavailable" });
      }
      return res.json({ brandId: data });
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }
  });

  return router;
}

module.exports = { createWorkspaceTeamRouter };
