const express = require("express");
const { createHash, randomBytes } = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const { platformInvitationEmailConfig, encryptInvitationCode } = require("../services/workspaceInvitationEmail.service");
const { getClerkClient } = require("../services/clerkMetadata.service");
const { createClient } = require("@supabase/supabase-js");
const { createGroqBillingEvidenceHandlers } = require("../controllers/groqBillingEvidence.controller");
const { createAssistantSettingsHandler } = require("../controllers/assistantSettings.controller");
const { registerPlatformTrialRoutes } = require("../controllers/platformTrial.controller");
const { registerPlatformWalletRefundRoutes } = require("../controllers/platformWalletRefund.controller");
const { requirePlatformTeam, requirePlatformInvitee, requireRecentPlatformOwner, requireRecentPlatformMfa } = require("../middleware/platformTeam.middleware");
const { parseStaleReservationCursor, readPlatformFundedUsageReview } = require("../services/aiUsageReconciliation.service");
const { parseRegionalReviewCursor, readRegionalFundedUsageReview, revalidateRegionalFundedUsageReview } =
  require("../services/regionalFundedUsageReview.service");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const invitationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const subscriptionSupportStates = new Set([
  "review_required", "awaiting_verified_paid_period", "current_verified_paid_period",
  "ended_verified_paid_period", "no_subscription"
]);
const shopifyConnectionStates = new Set(["active", "disconnected", "error"]);
const workspaceReadPermissions = new Set(["inbox_review", "onboarding", "subscription_support", "support_activity", "subscription_finance", "assistant_settings"]);
const unsignedAmountPattern = /^(0|[1-9][0-9]{0,18})$/;
const purchasedCreditFields = ["purchasedUnits", "refundedUnits", "usedUnits", "availableUnits", "reviewUnits", "heldUnits"];
const unsignedCreditUnitsPattern = /^(0|[1-9][0-9]{0,37})$/;
const signedAmountPattern = /^(0|-?[1-9][0-9]{0,18})$/;

const settlementFields = ["creditMinor", "debitMinor", "feeMinor", "taxMinor"];
const settlementDayPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function validateSettlementTotals(rows) {
  if (!Array.isArray(rows) || rows.length > 2) return null;
  const seen = new Set();
  const validated = [];
  for (const entry of rows) {
    const { currency, matchedEntries, creditMinor, debitMinor, feeMinor, taxMinor } = entry ?? {};
    if (!["INR", "USD"].includes(currency) || seen.has(currency) ||
        !Number.isSafeInteger(matchedEntries) || matchedEntries < 1 ||
        !settlementFields.every(field => typeof entry[field] === "string" && unsignedAmountPattern.test(entry[field]))) {
      return null;
    }
    seen.add(currency);
    validated.push({ currency, matchedEntries, creditMinor, debitMinor, feeMinor, taxMinor });
  }
  return validated;
}

const staffRoles = new Set(["cofounder_admin", "technical_admin", "operations_manager", "support_staff"]);
const delegableInvitationRoles = new Set(["technical_admin", "operations_manager", "support_staff"]);
const clerkUserPattern = /^user_[A-Za-z0-9]{1,190}$/;
const finiteTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));

function invitationPermissions(rows) {
  if (!Array.isArray(rows) || rows.length > 3) return null;
  const roles = new Set();
  const permissions = [];
  for (const row of rows) {
    if (!row || !delegableInvitationRoles.has(row.role) || !finiteTime(row.expiresAt) || roles.has(row.role)) return null;
    roles.add(row.role);
    if (Date.parse(row.expiresAt) > Date.now()) permissions.push({ role: row.role, expiresAt: row.expiresAt });
  }
  return permissions;
}

function invitationDelegationPage(rows) {
  if (!Array.isArray(rows) || rows.length > 50) return null;
  const ids = new Set();
  const delegations = [];
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !invitationIdPattern.test(row.id) || ids.has(row.id) ||
        !delegableInvitationRoles.has(row.role) || typeof row.grantedBy !== "string" || !clerkUserPattern.test(row.grantedBy) ||
        !finiteTime(row.grantedAt) || !finiteTime(row.expiresAt) || Date.parse(row.expiresAt) <= Date.parse(row.grantedAt)) return null;
    if (row.revokedAt === null) {
      if (row.revokedBy !== null || row.reason !== null) return null;
    } else if (!finiteTime(row.revokedAt) || Date.parse(row.revokedAt) < Date.parse(row.grantedAt) ||
        (row.reason === "owner_revoked" ? typeof row.revokedBy !== "string" || !clerkUserPattern.test(row.revokedBy) :
          row.reason !== "authority_changed" || row.revokedBy !== null)) return null;
    ids.add(row.id);
    const { id, role, grantedAt, expiresAt, grantedBy, revokedAt, revokedBy, reason } = row;
    delegations.push({ id, role, grantedAt, expiresAt, grantedBy, revokedAt, revokedBy, reason });
  }
  return delegations;
}


function createPlatformTeamRouter({
  env = process.env, connect = createClient, loadSession,
  getClerkUser = userId => getClerkClient().users.getUser(userId)
} = {}) {
  const router = express.Router();
  const sessionOptions = { env, connect, loadSession };
  const invitationLimit = rateLimit({
    windowMs: 60_000, limit: 10, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false
  });

  const mfaStatusLimit = rateLimit({
    windowMs: 60_000, limit: 15, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false
  });

  router.post("/invitations/accept", requirePlatformInvitee(sessionOptions), requireRecentPlatformMfa,
    invitationLimit, async (req, res) => {
      const token = req.body?.token;
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({ error: "invalid_invitation_token" });
      }
      try {
        const user = await getClerkUser(req.auth.userId);
        const verifiedEmails = (user.emailAddresses || [])
          .filter(address => address.verification?.status === "verified" && address.emailAddress)
          .map(address => address.emailAddress.trim().toLowerCase());
        if (user.id !== req.auth.userId || user.banned || user.locked || !verifiedEmails.length) {
          return res.status(403).json({ error: "invitation_unavailable" });
        }
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc("accept_platform_team_invitation", {
          p_user: req.auth.userId, p_verified_emails: verifiedEmails,
          p_credential_hash: createHash("sha256").update(token).digest("hex")
        });
        if (error) return res.status(503).json({ error: "platform_access_unavailable" });
        if (data !== true) return res.status(403).json({ error: "invitation_unavailable" });
        return res.status(204).end();
      } catch {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
    });

  const verifyPlatformTeam = requirePlatformTeam(sessionOptions);
  router.use(verifyPlatformTeam);
  registerPlatformWalletRefundRoutes(router, { env, connect });
  registerPlatformTrialRoutes(router, { env, connect });
  const groqBillingEvidence = createGroqBillingEvidenceHandlers({ env, connect });
  const recordExpenseLimit = rateLimit({
    windowMs: 60_000, limit: 10, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false
  });
  const recordAllocationLimit = rateLimit({
    windowMs: 60_000, limit: 10, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false
  });
  router.get("/groq-billing-evidence", groqBillingEvidence.read);
  router.post("/groq-billing-evidence", requireRecentPlatformOwner, recordExpenseLimit, groqBillingEvidence.record);
  router.get("/groq-billing-evidence/:invoiceId/workspace-allocations", groqBillingEvidence.readAllocation);
  router.post("/groq-billing-evidence/:invoiceId/workspace-allocations",
    requireRecentPlatformOwner, recordAllocationLimit, groqBillingEvidence.recordAllocation);
  router.get("/workspaces/:brandId/groq-billed-cost", groqBillingEvidence.readWorkspaceCost);

  const delegationLimit = rateLimit({
    windowMs: 60_000, limit: 10, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false
  });

  const inviteDenied = res => res.status(403).json({ error: "platform_invitation_permission_required" });
  const inviteUnavailable = res => res.status(503).json({ error: "platform_access_unavailable" });

  async function loadInvitationPermissions(req) {
    const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    const { data, error } = await db.rpc("read_platform_invitation_permissions", { p_actor: req.auth.userId });
    if (error) throw error;
    return data === null ? [] : invitationPermissions(data);
  }

  async function requireInvitationManager(req, res, next) {
    if (req.platformTeamRole === "platform_owner") return next();
    if (req.platformTeamRole !== "cofounder_admin") return inviteDenied(res);
    try {
      const permissions = await loadInvitationPermissions(req);
      if (!permissions) return inviteUnavailable(res);
      if (!permissions.length) return inviteDenied(res);
      req.invitationPermissions = permissions;
      return next();
    } catch {
      return inviteUnavailable(res);
    }
  }

  router.get("/invitation-permissions", async (req, res) => {
    if (req.platformTeamRole !== "cofounder_admin") return inviteDenied(res);
    try {
      const permissions = await loadInvitationPermissions(req);
      if (!permissions) return inviteUnavailable(res);
      return res.json({ permissions });
    } catch {
      return inviteUnavailable(res);
    }
  });

  router.get("/members/:memberId/invitation-delegations", async (req, res) => {
    if (req.platformTeamRole !== "platform_owner") return inviteDenied(res);
    const { memberId } = req.params;
    const { after } = req.query;
    if (!clerkUserPattern.test(memberId) || (after !== undefined &&
        (typeof after !== "string" || !invitationIdPattern.test(after)))) {
      return res.status(400).json({ error: "invalid_invitation_delegation" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_invitation_delegations", {
        p_actor: req.auth.userId, p_member: memberId, p_after: after ?? null
      });
      if (error) return inviteUnavailable(res);
      if (data === null) return inviteDenied(res);
      const delegations = invitationDelegationPage(data);
      if (!delegations) return inviteUnavailable(res);
      return res.json({ delegations, next: delegations.length === 50 ? delegations.at(-1).id : null });
    } catch {
      return inviteUnavailable(res);
    }
  });

  router.post("/members/:memberId/invitation-delegations", requireRecentPlatformOwner, delegationLimit, async (req, res) => {
    const { memberId } = req.params;
    const { role, expiresAt } = req.body ?? {};
    if (!clerkUserPattern.test(memberId) || !delegableInvitationRoles.has(role) || typeof expiresAt !== "string" ||
        !/^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(expiresAt) ||
        !finiteTime(expiresAt) || new Date(expiresAt).toISOString() !== expiresAt || Date.parse(expiresAt) <= Date.now() ||
        Object.keys(req.body).some(field => field !== "role" && field !== "expiresAt")) {
      return res.status(400).json({ error: "invalid_invitation_delegation" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("grant_platform_invitation_delegation", {
        p_actor: req.auth.userId, p_member: memberId, p_role: role, p_expires: expiresAt
      });
      if (error) return inviteUnavailable(res);
      if (data === null) return res.status(409).json({ error: "invitation_delegation_unavailable" });
      if (typeof data !== "string" || !invitationIdPattern.test(data)) return inviteUnavailable(res);
      return res.status(201).json({ delegationId: data });
    } catch {
      return inviteUnavailable(res);
    }
  });

  router.delete("/members/:memberId/invitation-delegations/:delegationId", requireRecentPlatformOwner, delegationLimit,
    async (req, res) => {
      const { memberId, delegationId } = req.params;
      if (!clerkUserPattern.test(memberId) || !invitationIdPattern.test(delegationId)) {
        return res.status(400).json({ error: "invalid_invitation_delegation" });
      }
      try {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc("revoke_platform_invitation_delegation", {
          p_actor: req.auth.userId, p_member: memberId, p_delegation: delegationId
        });
        if (error) return inviteUnavailable(res);
        if (data !== true) return inviteDenied(res);
        return res.status(204).end();
      } catch {
        return inviteUnavailable(res);
      }
    });

  async function issueInvitation(req, res) {
    const { invitationId } = req.params;
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const role = req.body?.role;
    if (invitationId && !invitationIdPattern.test(invitationId)) {
      return res.status(400).json({ error: "invalid_invitation_id" });
    }
    if (!invitationId && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !staffRoles.has(role))) {
      return res.status(400).json({ error: "invalid_invitation_details" });
    }
    if (!invitationId && req.invitationPermissions && !req.invitationPermissions.some(permission => permission.role === role)) {
      return inviteDenied(res);
    }
    const delivery = req.body?.delivery ?? "manual";
    if (!["manual", "email"].includes(delivery)) return res.status(400).json({ error: "invalid_invitation_delivery" });
    const emailConfig = delivery === "email" ? platformInvitationEmailConfig(env) : null;
    if (delivery === "email" && (!emailConfig || (!invitationId && email !== emailConfig.recipient))) {
      return res.status(503).json({ error: "invitation_email_unavailable" });
    }
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest("hex");
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const details = { p_actor: req.auth.userId, p_email: invitationId ? null : email,
        p_role: invitationId ? null : role };
      const { data, error } = emailConfig
        ? await db.rpc("queue_platform_team_invitation_email", {
          ...details, p_token_hash: hash, p_invitation_id: invitationId ?? null,
          p_test_recipient: emailConfig.recipient, p_encrypted_code: encryptInvitationCode(token, hash, emailConfig.key)
        })
        : await db.rpc("reserve_platform_team_invitation", {
          ...details, p_replaces: invitationId ?? null, p_credential_hash: hash
        });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(409).json({ error: "invitation_unavailable" });
      if (typeof data !== "string" || !invitationIdPattern.test(data)) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.status(201).json(emailConfig ? { invitationId: data, delivery: "queued" } : { invitationId: data, token });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  }

  router.get("/invitations", requireInvitationManager, async (req, res) => {
    const { after } = req.query;
    if (after !== undefined && (typeof after !== "string" || !invitationIdPattern.test(after))) {
      return res.status(400).json({ error: "invalid_invitation_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_team_invitations", {
        p_actor: req.auth.userId, p_after: after ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return inviteDenied(res);
      const emailConfig = platformInvitationEmailConfig(env);
      return res.json({
        invitations: data, next: data.length === 50 ? data.at(-1).invitationId : null,
        ...(emailConfig ? { emailTestRecipient: emailConfig.recipient } : {})
      });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });
  router.post("/invitations", requireRecentPlatformMfa, requireInvitationManager, invitationLimit, issueInvitation);
  router.post("/invitations/:invitationId/resend", requireRecentPlatformMfa, requireInvitationManager, invitationLimit, issueInvitation);
  router.delete("/invitations/:invitationId", requireRecentPlatformMfa, requireInvitationManager, invitationLimit, async (req, res) => {
    const { invitationId } = req.params;
    if (!invitationIdPattern.test(invitationId)) return res.status(400).json({ error: "invalid_invitation_id" });
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("revoke_platform_team_invitation", {
        p_actor: req.auth.userId, p_invitation: invitationId
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data !== true) return res.status(403).json({ error: "invitation_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/me", (req, res) => res.json({ role: req.platformTeamRole }));

  router.get("/workspaces", async (req, res) => {
    const after = req.query.after;
    if (after !== undefined && (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(after))) {
      return res.status(400).json({ error: "invalid_workspace_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_team_workspace_scopes", {
        p_user_id: req.auth.userId,
        p_after_brand: after ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      return res.json({
        workspaces: data,
        next: data.length === 50 ? data.at(-1).brandId : null
      });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });
  router.post("/workspaces/revalidate", async (req, res) => {
    const { brandIds } = req.body || {};
    if (!Array.isArray(brandIds) || !brandIds.length || brandIds.length > 50 ||
        brandIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id))) {
      return res.status(400).json({ error: "invalid_workspace_ids" });
    }
    try {
      const requested = new Set(brandIds);
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("refresh_platform_workspace_grant_expiry", {
        p_actor: req.auth.userId, p_brand_ids: [...requested]
      }).abortSignal(AbortSignal.timeout(6000));
      if (error || (data !== null && (!Array.isArray(data) || data.length > requested.size || data.some(grant =>
        !requested.has(grant?.brandId) || typeof grant.expiresAt !== "string" || !Number.isFinite(Date.parse(grant.expiresAt))
      )))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      const grants = data.map(({ brandId, expiresAt }) => ({ brandId, expiresAt }));
      const activeBrandIds = grants.map(grant => grant.brandId);
      if (new Set(activeBrandIds).size !== activeBrandIds.length) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ brandIds: activeBrandIds, grants });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });
  router.get("/workspaces/:brandId/setup", async (req, res) => {
    const { brandId } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId)) {
      return res.status(400).json({ error: "invalid_workspace_id" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_workspace_setup_status", {
        p_actor: req.auth.userId, p_brand_id: brandId
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      if (data?.brandId !== brandId || typeof data.name !== "string" || typeof data.scopeExpiresAt !== "string"
          || typeof data.websiteInstallationConfirmed !== "boolean" || typeof data.whatsappConnected !== "boolean"
          || typeof data.instagramConnected !== "boolean") {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      const review = data.inboxReview;
      const canReadTechnicalDiagnostics = ["platform_owner", "technical_admin"].includes(req.platformTeamRole);
      const showReview = canReadTechnicalDiagnostics &&
        typeof review?.whatsapp === "boolean" && typeof review.instagram === "boolean";
      const onboarding = data.onboarding;
      const canSupportOnboarding = ["platform_owner", "cofounder_admin", "operations_manager"].includes(req.platformTeamRole);
      const showOnboarding = canSupportOnboarding &&
        typeof onboarding?.playgroundConfirmed === "boolean" && typeof onboarding.liveMessageConfirmed === "boolean";
      const activity = data.supportActivity;
      const showActivity = canSupportOnboarding &&
        [activity?.conversations, activity?.humanReplies, activity?.escalatedTurns].every(
          value => Number.isSafeInteger(value) && value >= 0
        );
      return res.json({
        ...(showActivity ? { supportActivity: {
          conversations: activity.conversations, humanReplies: activity.humanReplies, escalatedTurns: activity.escalatedTurns
        } } : {}),
        ...(canReadTechnicalDiagnostics && shopifyConnectionStates.has(data.shopifyStatus)
          ? { shopifyStatus: data.shopifyStatus } : {}),
        ...(canSupportOnboarding && subscriptionSupportStates.has(data.subscriptionSupport)
          ? { subscriptionSupport: data.subscriptionSupport } : {}),
        ...(showOnboarding ? { onboarding: {
          playgroundConfirmed: onboarding.playgroundConfirmed, liveMessageConfirmed: onboarding.liveMessageConfirmed
        } } : {}),
        ...(showReview ? { inboxReview: { whatsapp: review.whatsapp, instagram: review.instagram } } : {}),
        brandId, name: data.name, scopeExpiresAt: data.scopeExpiresAt,
        websiteInstallationConfirmed: data.websiteInstallationConfirmed,
        whatsappConnected: data.whatsappConnected, instagramConnected: data.instagramConnected
      });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  const workspaceAssistantSettings = createAssistantSettingsHandler({
    env, connect, rpc: "platform_workspace_assistant_settings",
    deniedError: "platform_access_denied", unavailableError: "platform_access_unavailable"
  });
  function requirePlatformAssistantRole(req, res, next) {
    if (!["platform_owner", "cofounder_admin", "technical_admin"].includes(req.platformTeamRole)) {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    return next();
  }
  router.get("/workspaces/:brandId/assistant-settings", requirePlatformAssistantRole, workspaceAssistantSettings);
  router.patch("/workspaces/:brandId/assistant-settings", requireRecentPlatformMfa, requirePlatformAssistantRole,
    workspaceAssistantSettings);

  router.get("/subscription-portfolio", async (req, res) => {
    if (!["platform_owner", "cofounder_admin"].includes(req.platformTeamRole)) {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_subscription_portfolio", { p_actor: req.auth.userId });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      const { currency, asOf, scopeExpiresAt, scopedWorkspaces, paidWorkspaces, renewableWorkspaces,
        mrrPaise, arrPaise, chargesPaise, refundsPaise, netPostedPaise, groqListCost, razorpaySettlement } = data ?? {};
      const amounts = [mrrPaise, arrPaise, chargesPaise, refundsPaise];
      const counts = [scopedWorkspaces, paidWorkspaces, renewableWorkspaces];
      if (currency !== "INR" || typeof asOf !== "string" || !Number.isFinite(Date.parse(asOf)) ||
          !counts.every(count => Number.isSafeInteger(count) && count >= 0) ||
          paidWorkspaces > scopedWorkspaces || renewableWorkspaces > paidWorkspaces ||
          (scopedWorkspaces === 0 ? scopeExpiresAt !== null :
            typeof scopeExpiresAt !== "string" || !(Date.parse(scopeExpiresAt) > Date.parse(asOf))) ||
          !amounts.every(amount => typeof amount === "string" && unsignedAmountPattern.test(amount)) ||
          typeof netPostedPaise !== "string" || !signedAmountPattern.test(netPostedPaise) ||
          BigInt(mrrPaise) * 12n !== BigInt(arrPaise) || BigInt(chargesPaise) - BigInt(refundsPaise) !== BigInt(netPostedPaise) ||
          (renewableWorkspaces === 0) !== (mrrPaise === "0") ||
          (scopedWorkspaces === 0 && (chargesPaise !== "0" || refundsPaise !== "0"))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      const { currency: costCurrency, basis, totalRequests, pricedRequests, rangedRequests, unpricedRequests,
        zeroTokenRequests, lowerPicoUsd, upperPicoUsd } = groqListCost ?? {};
      const costCounts = [totalRequests, pricedRequests, rangedRequests, unpricedRequests, zeroTokenRequests];
      if (costCurrency !== "USD" || basis !== "groq_on_demand_list" ||
          !costCounts.every(count => Number.isSafeInteger(count) && count >= 0) ||
          totalRequests - zeroTokenRequests - pricedRequests !== unpricedRequests ||
          rangedRequests > pricedRequests || (scopedWorkspaces === 0 && totalRequests !== 0) ||
          (pricedRequests === 0 ? lowerPicoUsd !== null || upperPicoUsd !== null :
            ![lowerPicoUsd, upperPicoUsd].every(amount => typeof amount === "string" && unsignedAmountPattern.test(amount)) ||
            BigInt(lowerPicoUsd) > BigInt(upperPicoUsd) || (rangedRequests > 0) !== (lowerPicoUsd !== upperPicoUsd))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (scopeExpiresAt && Date.parse(scopeExpiresAt) <= Date.now()) {
        return res.status(403).json({ error: "platform_access_denied" });
      }
      const { mode, from, through } = razorpaySettlement ?? {};
      const subscriptions = validateSettlementTotals(razorpaySettlement?.subscriptions);
      const prepaidWallet = validateSettlementTotals(razorpaySettlement?.prepaidWallet);
      const reportDay = new Date(Date.parse(asOf) + 330 * 60000);
      const endOfLastDay = Math.floor(reportDay.getTime() / 86400000) * 86400000;
      if (mode !== "test" || !subscriptions || !prepaidWallet ||
          ![from, through].every(day => typeof day === "string" && settlementDayPattern.test(day)) ||
          from !== new Date(endOfLastDay - 30 * 86400000).toISOString().slice(0, 10) ||
          through !== new Date(endOfLastDay - 86400000).toISOString().slice(0, 10) ||
          (scopedWorkspaces === 0 && (subscriptions.length || prepaidWallet.length)) ||
          (req.platformTeamRole !== "platform_owner" && prepaidWallet.length)) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ currency, asOf, scopeExpiresAt, scopedWorkspaces, paidWorkspaces, renewableWorkspaces,
        mrrPaise, arrPaise, chargesPaise, refundsPaise, netPostedPaise,
        groqListCost: { currency: costCurrency, basis, totalRequests, pricedRequests, rangedRequests,
          unpricedRequests, zeroTokenRequests, lowerPicoUsd, upperPicoUsd },
        razorpaySettlement: { mode, from, through, subscriptions, prepaidWallet } });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspaces/:brandId/subscription-finance", async (req, res) => {
    const { brandId } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId)) {
      return res.status(400).json({ error: "invalid_workspace_id" });
    }
    if (!["platform_owner", "cofounder_admin"].includes(req.platformTeamRole)) {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_subscription_financial_summary", {
        p_actor: req.auth.userId, p_brand_id: brandId
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      const { chargesPaise, refundsPaise, netPostedPaise } = data ?? {};
      if (data?.brandId !== brandId || data.currency !== "INR" ||
          typeof chargesPaise !== "string" || !unsignedAmountPattern.test(chargesPaise) ||
          typeof refundsPaise !== "string" || !unsignedAmountPattern.test(refundsPaise) ||
          typeof netPostedPaise !== "string" || !signedAmountPattern.test(netPostedPaise) ||
          BigInt(chargesPaise) - BigInt(refundsPaise) !== BigInt(netPostedPaise)) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ brandId, currency: data.currency, chargesPaise, refundsPaise, netPostedPaise });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspaces/:brandId/wallet-ledger", async (req, res) => {
    const { brandId } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId)) {
      return res.status(400).json({ error: "invalid_workspace_id" });
    }
    if (req.platformTeamRole !== "platform_owner") {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_wallet_ledger", {
        p_actor: req.auth.userId, p_brand_id: brandId
      });
      if (!error && data === null) return res.status(403).json({ error: "platform_access_denied" });
      const { currency, availableSubpaise, reservedSubpaise, depositsSubpaise, usageSubpaise,
        refundsSubpaise, correctionsSubpaise } = data ?? {};
      if (error || data?.brandId !== brandId || currency !== "INR" ||
          ![availableSubpaise, reservedSubpaise].every(value =>
            typeof value === "string" && unsignedAmountPattern.test(value)) ||
          ![depositsSubpaise, usageSubpaise, refundsSubpaise, correctionsSubpaise].every(value =>
            typeof value === "string" && /^(0|-?[1-9][0-9]{0,37})$/.test(value))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      const summary = { brandId, currency, availableSubpaise, reservedSubpaise, depositsSubpaise,
        usageSubpaise, refundsSubpaise, correctionsSubpaise };
      if (data.purchasedCredit === undefined) return res.json(summary);
      const { purchasedCredit, scopeExpiresAt } = data;
      if (typeof scopeExpiresAt !== "string" || !Number.isFinite(Date.parse(scopeExpiresAt)) ||
          !purchasedCreditFields.every(field => typeof purchasedCredit?.[field] === "string" &&
            unsignedCreditUnitsPattern.test(purchasedCredit[field]))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (Date.parse(scopeExpiresAt) <= Date.now()) {
        return res.status(403).json({ error: "platform_access_denied" });
      }
      const { purchasedUnits, refundedUnits, usedUnits, availableUnits, reviewUnits, heldUnits, purchaseFundingUnderReview } = purchasedCredit;
      if (purchaseFundingUnderReview !== undefined &&
          (typeof purchaseFundingUnderReview !== "boolean" || (!purchaseFundingUnderReview && reviewUnits !== "0"))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (BigInt(purchasedUnits) - BigInt(refundedUnits) - BigInt(usedUnits) !==
          BigInt(availableUnits) + BigInt(reviewUnits) + BigInt(heldUnits)) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ ...summary, scopeExpiresAt, purchasedCredit: {
        purchasedUnits, refundedUnits, usedUnits, availableUnits, reviewUnits, heldUnits,
        purchaseFundingUnderReview
      } });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspaces/:brandId/funded-usage-review", async (req, res) => {
    if (env.AI_FUNDED_USAGE_ENABLED !== "true" || env.AI_WALLET_FOUNDATION_ENABLED !== "true") {
      return res.status(404).json({ error: "not_found" });
    }
    if (req.platformTeamRole !== "platform_owner") {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    const { brandId } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId)) return res.status(400).json({ error: "invalid_workspace_id" });
    const cursor = req.query.after;
    const after = cursor === undefined ? null : parseStaleReservationCursor(cursor);
    if (cursor !== undefined && !after) return res.status(400).json({ error: "invalid_usage_review_cursor" });
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const review = await readPlatformFundedUsageReview(db, req.auth.userId, brandId, after);
      if (review === null) return res.status(403).json({ error: "platform_access_denied" });
      return res.json(review);
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspaces/:brandId/regional-funded-usage-review", (_req, res, next) => {
    if (env.NODE_ENV !== "staging" || env.REGIONAL_FUNDED_USAGE_REVIEW_TEST_ENABLED !== "true" ||
        !isBillingTestDatabaseConfigured(env) ||
        new URL(env.SUPABASE_URL).origin !== "https://eqhuiejxacgjmgrbubgw.supabase.co") {
      return res.status(404).json({ error: "not_found" });
    }
    next();
  }, requireRecentPlatformOwner, async (req, res) => {
    const { brandId } = req.params;
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(brandId) || brandId === "teviq") {
      return res.status(400).json({ error: "invalid_workspace_id" });
    }
    const { after: cursor, ...unknown } = req.query;
    const after = cursor === undefined ? null : parseRegionalReviewCursor(cursor, brandId);
    if (Object.keys(unknown).length || (cursor !== undefined && !after)) {
      return res.status(400).json({ error: "invalid_usage_review_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const review = await readRegionalFundedUsageReview(db, req.auth.userId, brandId, after);
      if (review === null) return res.status(403).json({ error: "platform_access_denied" });

      let activeOwner = false;
      await verifyPlatformTeam(req, res, () =>
        requireRecentPlatformOwner(req, res, () => { activeOwner = true; }));
      if (!activeOwner) return;
      if (!await revalidateRegionalFundedUsageReview(db, req.auth.userId, brandId)) {
        return res.status(403).json({ error: "platform_access_denied" });
      }
      return requireRecentPlatformOwner(req, res, () => res.json(review));
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.post("/workspaces/:brandId/delivery-review/:eventId/retry", requireRecentPlatformOwner, async (req, res) => {
    const { brandId, eventId } = req.params;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(brandId) || !/^[1-9][0-9]{0,18}$/.test(eventId)
        || BigInt(eventId) > 9223372036854775807n || reason.length < 10 || reason.length > 1000) {
      return res.status(400).json({ error: "invalid_review" });
    }
    if (req.body?.confirmedNotDelivered !== true) {
      return res.status(400).json({ error: "delivery_confirmation_required" });
    }

    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("retry_platform_workspace_reply", {
        p_actor: req.auth.userId, p_brand_id: brandId, p_event_id: eventId, p_reason: reason
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === "denied") return res.status(403).json({ error: "platform_access_denied" });
      if (data === "state_changed") return res.status(409).json({ error: "review_state_changed" });
      if (data === "queued") return res.status(202).json({ status: "queued" });
      return res.status(503).json({ error: "platform_access_unavailable" });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/member-counts", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_team_member_counts", { p_actor: req.auth.userId });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "platform_owner_required" });
      if (!["active", "suspended", "removed"].every(status => Number.isSafeInteger(data?.[status]) && data[status] >= 0)) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ active: data.active, suspended: data.suspended, removed: data.removed });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/members", async (req, res) => {
    const { after, role, status, userPrefix } = req.query;
    if (after !== undefined && (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(after))) {
      return res.status(400).json({ error: "invalid_member_cursor" });
    }
    if ((role !== undefined && role !== "platform_owner" && !staffRoles.has(role)) ||
        (status !== undefined && !["active", "suspended", "removed"].includes(status)) ||
        (userPrefix !== undefined && (typeof userPrefix !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(userPrefix)))) {
      return res.status(400).json({ error: "invalid_member_filter" });
    }
    const filtered = role !== undefined || status !== undefined || userPrefix !== undefined;
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const scope = { p_actor: req.auth.userId, p_after_user: after ?? null };
      const { data, error } = filtered
        ? await db.rpc("filter_platform_team_members", {
            ...scope, p_role: role ?? null, p_status: status ?? null, p_user_prefix: userPrefix ?? null
          })
        : await db.rpc("list_platform_team_members", scope);
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_owner_required" });
      const members = data.slice(0, 50);
      const hasMore = filtered ? data.length > 50 : members.length === 50;
      return res.json({ members, next: hasMore ? members.at(-1).userId : null });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/members/:memberId/mfa", requireRecentPlatformOwner, mfaStatusLimit, async (req, res) => {
    const { memberId } = req.params;
    if (!env.CLERK_SECRET_KEY?.startsWith("sk_test_")) {
      return res.status(503).json({ error: "platform_mfa_status_unavailable" });
    }
    if (!/^user_[A-Za-z0-9]{1,195}$/.test(memberId)) {
      return res.status(400).json({ error: "invalid_platform_member" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      async function mayReadMember() {
        const { data, error } = await db.rpc("filter_platform_team_members", {
          p_actor: req.auth.userId, p_after_user: null, p_role: null,
          p_status: null, p_user_prefix: memberId
        });
        if (error || (data !== null && !Array.isArray(data))) throw new Error("Membership read unavailable");
        return data?.some(member => member.userId === memberId && ["active", "suspended"].includes(member.status));
      }

      if (!await mayReadMember()) return res.status(403).json({ error: "platform_membership_unavailable" });
      const user = await getClerkUser(memberId);
      if (!await mayReadMember()) return res.status(403).json({ error: "platform_membership_unavailable" });
      if (user?.id !== memberId || typeof user.twoFactorEnabled !== "boolean") {
        return res.status(503).json({ error: "platform_mfa_status_unavailable" });
      }
      return res.json({ enrolled: user.twoFactorEnabled });
    } catch {
      return res.status(503).json({ error: "platform_mfa_status_unavailable" });
    }
  });

  router.patch("/members/:memberId", requireRecentPlatformOwner, async (req, res) => {
    const { role, status } = req.body || {};
    const statuses = ["active", "suspended", "removed"];
    if ((role === undefined && status === undefined) ||
        (role !== undefined && !staffRoles.has(role)) || (status !== undefined && !statuses.includes(status))) {
      return res.status(400).json({ error: "invalid_platform_membership" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("update_platform_team_member", {
        p_actor: req.auth.userId, p_member: req.params.memberId, p_role: role ?? null, p_status: status ?? null
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data !== true) return res.status(403).json({ error: "platform_membership_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/audit", async (req, res) => {
    if (req.platformTeamRole !== "platform_owner") {
      return res.status(403).json({ error: "platform_owner_required" });
    }
    const { beforeAt, beforeId } = req.query;
    const hasCursor = beforeAt !== undefined || beforeId !== undefined;
    if (hasCursor && (typeof beforeAt !== "string" || typeof beforeId !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(beforeAt)
        || !Number.isFinite(Date.parse(beforeAt))
        || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(beforeId))) {
      return res.status(400).json({ error: "invalid_audit_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_team_audit", {
        p_actor: req.auth.userId, p_before_at: beforeAt ?? null, p_before_id: beforeId ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_owner_required" });
      const last = data.length === 50 ? data.at(-1) : null;
      return res.json({
        events: data,
        next: last ? { beforeAt: last.occurredAt, beforeId: last.eventId } : null
      });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspace-scopes", async (req, res) => {
    if (req.platformTeamRole !== "platform_owner") {
      return res.status(403).json({ error: "platform_owner_required" });
    }
    const after = req.query.after;
    if (after !== undefined && (typeof after !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(after))) {
      return res.status(400).json({ error: "invalid_workspace_scope" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_workspace_grants", {
        p_actor: req.auth.userId, p_after: after ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_owner_required" });
      return res.json({ grants: data, next: data.length === 50 ? data.at(-1).scopeId : null });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/workspace-scopes/:scopeId/permissions", async (req, res) => {
    if (req.platformTeamRole !== "platform_owner") return res.status(403).json({ error: "platform_owner_required" });
    const { scopeId } = req.params;
    if (!invitationIdPattern.test(scopeId)) return res.status(400).json({ error: "invalid_workspace_scope_id" });
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_workspace_read_restrictions", {
        p_actor: req.auth.userId, p_scope_id: scopeId
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data === null) return res.status(403).json({ error: "platform_scope_unavailable" });
      if (![data?.restricted, data?.eligible].every(values =>
        Array.isArray(values) && values.every(permission => workspaceReadPermissions.has(permission)))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      return res.json({ restricted: data.restricted, eligible: data.eligible });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.put("/workspace-scopes/:scopeId/permissions/:permission", requireRecentPlatformOwner, async (req, res) => {
    const { scopeId, permission } = req.params;
    const restricted = req.body?.restricted;
    if (!invitationIdPattern.test(scopeId) || !workspaceReadPermissions.has(permission) || typeof restricted !== "boolean") {
      return res.status(400).json({ error: "invalid_platform_workspace_permission" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("set_platform_workspace_read_restriction", {
        p_actor: req.auth.userId, p_scope_id: scopeId, p_permission: permission, p_restricted: restricted
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data !== true) return res.status(403).json({ error: "platform_scope_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.post("/workspace-scopes", requireRecentPlatformOwner, async (req, res) => {
    const { memberId, brandId, expiresAt, evidenceReference } = req.body || {};
    if ([memberId, brandId, evidenceReference].some(value =>
      typeof value !== "string" || !value.trim() || value.length > 200)
      || typeof expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(expiresAt)
      || !Number.isFinite(Date.parse(expiresAt))) {
      return res.status(400).json({ error: "invalid_workspace_scope" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("grant_platform_team_workspace_scope", {
        p_actor: req.auth.userId, p_member: memberId, p_brand_id: brandId,
        p_expires_at: new Date(expiresAt).toISOString(), p_evidence_reference: evidenceReference
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (!data) return res.status(403).json({ error: "workspace_scope_unavailable" });
      return res.status(201).json({ scopeId: data });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.delete("/workspace-scopes/:scopeId", requireRecentPlatformOwner, async (req, res) => {
    const { scopeId } = req.params;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(scopeId)) {
      return res.status(400).json({ error: "invalid_workspace_scope" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("revoke_platform_team_workspace_scope", {
        p_actor: req.auth.userId, p_scope_id: scopeId
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (data !== true) return res.status(403).json({ error: "workspace_scope_unavailable" });
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.get("/owner-transfers", async (req, res) => {
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_team_owner_transfers", {
        p_actor: req.auth.userId
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      return res.json({ transfers: data });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.post("/owner-transfers", requireRecentPlatformOwner, async (req, res) => {
    const recipient = req.body?.recipientId;
    if (typeof recipient !== "string" || !recipient.trim() || recipient.length > 200) {
      return res.status(400).json({ error: "invalid_transfer_recipient" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("request_platform_team_owner_transfer", {
        p_actor: req.auth.userId, p_recipient: recipient
      });
      if (error) return res.status(503).json({ error: "platform_access_unavailable" });
      if (!data) return res.status(403).json({ error: "ownership_transfer_unavailable" });
      return res.status(201).json({ transferId: data });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  function resolveOwnerTransfer(rpc) {
    return async (req, res) => {
      const { transferId } = req.params;
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(transferId)) {
        return res.status(400).json({ error: "invalid_ownership_transfer" });
      }
      try {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc(rpc, {
          p_actor: req.auth.userId, p_transfer_id: transferId
        });
        if (error) return res.status(503).json({ error: "platform_access_unavailable" });
        if (data !== true) return res.status(403).json({ error: "ownership_transfer_unavailable" });
        return res.status(204).end();
      } catch {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
    };
  }
  router.post("/owner-transfers/:transferId/accept", requireRecentPlatformMfa,
    resolveOwnerTransfer("accept_platform_team_owner_transfer"));
  router.delete("/owner-transfers/:transferId", requireRecentPlatformMfa,
    resolveOwnerTransfer("cancel_platform_team_owner_transfer"));

  return router;
}

module.exports = { createPlatformTeamRouter };
