const { SUPPORT_LANGUAGES, REPLY_TONES } = require("../services/assistantSettings");

const workspaceIdPattern = /^[a-zA-Z0-9_-]{1,200}$/;
const settingsFields = new Set(["version", "replyTone", "salesLanguage"]);

function isVersion(value) {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

function isSettingsView(value) {
  return REPLY_TONES.has(value?.replyTone) &&
    (value.salesLanguage === null || SUPPORT_LANGUAGES.has(value.salesLanguage));
}

function createAssistantSettingsHandler({ env, connect, rpc, deniedError, unavailableError }) {
  return async function assistantSettings(req, res) {
    const { brandId } = req.params;
    if (!workspaceIdPattern.test(brandId)) {
      return res.status(400).json({ error: "invalid_workspace_id" });
    }

    const params = { p_actor: req.auth.userId, p_brand_id: brandId };
    if (req.method === "PATCH") {
      const input = req.body;
      if (!input || Array.isArray(input) || typeof input !== "object" ||
          Object.keys(input).some(key => !settingsFields.has(key)) || !isVersion(input.version) ||
          (input.replyTone === undefined && input.salesLanguage === undefined) ||
          (input.replyTone !== undefined && !REPLY_TONES.has(input.replyTone)) ||
          (input.salesLanguage !== undefined && !SUPPORT_LANGUAGES.has(input.salesLanguage))) {
        return res.status(400).json({ error: "invalid_assistant_settings" });
      }
      params.p_expected_version = input.version;
      params.p_reply_tone = input.replyTone ?? null;
      params.p_sales_language = input.salesLanguage ?? null;
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc(rpc, params);
      if (error) return res.status(503).json({ error: unavailableError });
      if (data === null) return res.status(403).json({ error: deniedError });
      if (data?.status === "conflict") return res.status(409).json({ error: "assistant_settings_conflict" });
      if (data?.status === "invalid") return res.status(400).json({ error: "invalid_assistant_settings" });
      if (data?.status !== "ok" || data.brandId !== brandId || !isSettingsView(data) || !isVersion(data.version)) {
        return res.status(503).json({ error: unavailableError });
      }
      return res.json({ brandId, ...settingsFieldsView(data), version: data.version });
    } catch {
      return res.status(503).json({ error: unavailableError });
    }
  };
}

function settingsFieldsView({ replyTone, salesLanguage }) {
  return { replyTone, salesLanguage };
}

function assistantSettingsAuditEvents(rows) {
  if (!Array.isArray(rows) || rows.length > 20) return null;
  const events = [];
  for (const row of rows) {
    if (typeof row?.eventId !== "string" || !["customer", "platform"].includes(row.source) ||
        typeof row.occurredAt !== "string" || !Number.isFinite(Date.parse(row.occurredAt)) ||
        (row.source === "customer" &&
          (typeof row.actorId !== "string" || !["owner", "admin"].includes(row.actorRole))) ||
        !isSettingsView(row.changes?.before) || !isSettingsView(row.changes?.after)) return null;
    events.push({
      eventId: row.eventId,
      source: row.source,
      occurredAt: row.occurredAt,
      ...(row.source === "customer" ? { actorId: row.actorId, actorRole: row.actorRole } : {}),
      changes: { before: settingsFieldsView(row.changes.before), after: settingsFieldsView(row.changes.after) }
    });
  }
  return events;
}

module.exports = { createAssistantSettingsHandler, assistantSettingsAuditEvents, workspaceIdPattern };
