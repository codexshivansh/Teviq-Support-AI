const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const { requirePlatformTeam, requireRecentPlatformOwner, requireRecentPlatformMfa } = require("../middleware/platformTeam.middleware");

function createPlatformTeamRouter({ env = process.env, connect = createClient, loadSession } = {}) {
  const router = express.Router();
  router.use(requirePlatformTeam({ env, connect, loadSession }));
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
  router.get("/members", async (req, res) => {
    const after = req.query.after;
    if (after !== undefined && (typeof after !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(after))) {
      return res.status(400).json({ error: "invalid_member_cursor" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("list_platform_team_members", {
        p_actor: req.auth.userId, p_after_user: after ?? null
      });
      if (error || (data !== null && !Array.isArray(data))) {
        return res.status(503).json({ error: "platform_access_unavailable" });
      }
      if (data === null) return res.status(403).json({ error: "platform_owner_required" });
      return res.json({ members: data, next: data.length === 50 ? data.at(-1).userId : null });
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
  });

  router.patch("/members/:memberId", requireRecentPlatformOwner, async (req, res) => {
    const { role, status } = req.body || {};
    const roles = ["cofounder_admin", "technical_admin", "operations_manager", "support_staff"];
    const statuses = ["active", "suspended", "removed"];
    if ((role === undefined && status === undefined) ||
        (role !== undefined && !roles.includes(role)) || (status !== undefined && !statuses.includes(status))) {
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
