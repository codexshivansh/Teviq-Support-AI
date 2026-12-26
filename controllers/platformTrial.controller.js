const { rateLimit } = require("express-rate-limit");
const { requireRecentPlatformOwner } = require("../middleware/platformTeam.middleware");

const brandPattern = /^[a-zA-Z0-9_-]{1,200}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const stateValues = new Set(["active", "upcoming", "expired", "suspended", "converted"]);
const numericFields = [
  "tokenCap", "costCapMicrorupees", "usedTokens", "heldTokens", "estimatedCostMicrorupees", "heldCostMicrorupees"
];
const requiredCapFields = ["tokenCap", "costCapMicrorupees", "expectedTokenCap", "expectedCostCapMicrorupees"];
const validBrand = value => typeof value === "string" && value !== "teviq" && brandPattern.test(value);
const validDate = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const validReason = value => typeof value === "string" && value.trim().length >= 3 && value.trim().length <= 240;
const exactKeys = (body, keys) => body && Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));

function projectTrial(row) {
  if (!row || !validBrand(row.brandId) || typeof row.name !== "string" || row.name.length > 200 ||
      !["INR", "USD"].includes(row.currency) || !["mandate", "manual_pilot"].includes(row.source) ||
      !stateValues.has(row.state) || !validDate(row.scopeExpiresAt) || !validDate(row.startsAt) ||
      !validDate(row.expiresAt) || Date.parse(row.startsAt) >= Date.parse(row.expiresAt) ||
      !numericFields.every(field => Number.isSafeInteger(row[field]) && row[field] >= 0) ||
      !positiveInteger(row.tokenCap) || !positiveInteger(row.costCapMicrorupees)) {
    throw new Error("Invalid regional trial record");
  }
  const { brandId, name, currency, source, state, scopeExpiresAt, startsAt, expiresAt } = row;
  return { brandId, name, currency, source, state, scopeExpiresAt, startsAt, expiresAt,
    ...Object.fromEntries(numericFields.map(field => [field, row[field]])) };
}

function registerPlatformTrialRoutes(router, { env, connect }) {
  const available = (_req, res, next) => {
    if (env.PLATFORM_TRIAL_ADMIN_STAGING_ENABLED !== "true" || env.NODE_ENV === "production") {
      return res.status(404).json({ error: "not_found" });
    }
    return next();
  };
  const owner = (req, res, next) => req.platformTeamRole === "platform_owner" ? next()
    : res.status(403).json({ error: "platform_owner_required" });
  const actionLimit = rateLimit({ windowMs: 60000, limit: 10,
    keyGenerator: req => req.auth.userId, standardHeaders: true, legacyHeaders: false });
  const database = () => connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const unavailable = res => res.status(503).json({ error: "trial_admin_unavailable" });
  const denied = res => res.status(403).json({ error: "platform_trial_access_denied" });
  const invalid = res => res.status(400).json({ error: "invalid_platform_trial_request" });

  router.get("/trials", available, owner, async (req, res) => {
    const { after } = req.query;
    if (after !== undefined && !validBrand(after)) return invalid(res);
    try {
      const { data, error } = await database().rpc("list_platform_regional_trials", {
        p_actor: req.auth.userId, p_after: after ?? null
      });
      if (error) return unavailable(res);
      if (data === null) return denied(res);
      if (!Array.isArray(data) || data.length > 21) return unavailable(res);
      const page = data.map(projectTrial);
      if (new Set(page.map(trial => trial.brandId)).size !== page.length) return unavailable(res);
      const now = Date.now();
      const items = page.slice(0, 20).filter(trial => Date.parse(trial.scopeExpiresAt) > now);
      return res.json({ items, next: page.length === 21 ? page[19].brandId : null });
    } catch {
      return unavailable(res);
    }
  });

  router.patch("/workspaces/:brandId/trial", available, requireRecentPlatformOwner, actionLimit, async (req, res) => {
    const { action, reason, tokenCap, costCapMicrorupees, expectedTokenCap, expectedCostCapMicrorupees } = req.body ?? {};
    const { brandId } = req.params;
    const adjust = action === "adjust_caps" && exactKeys(req.body, ["action","reason", ...requiredCapFields]) &&
      requiredCapFields.every(field => positiveInteger(req.body[field])) && tokenCap <= 9_007_199_252_740_991;
    const suspend = action === "suspend" && exactKeys(req.body, ["action","reason"]);
    if (!validBrand(brandId) || !validReason(reason) || (!adjust && !suspend)) return invalid(res);
    try {
      const { data, error } = await database().rpc("adjust_platform_regional_trial", {
        p_actor: req.auth.userId, p_brand: brandId, p_action: action, p_reason: reason.trim(),
        p_token_cap: tokenCap ?? null, p_cost_cap: costCapMicrorupees ?? null,
        p_expected_tokens: expectedTokenCap ?? null, p_expected_cost: expectedCostCapMicrorupees ?? null
      });
      if (error) return unavailable(res);
      if (data === "denied") return denied(res);
      if (data === "invalid") return invalid(res);
      if (["unavailable","changed","cap_below_usage"].includes(data)) {
        return res.status(409).json({ error: "platform_trial_" + data });
      }
      if (data !== "updated" && data !== "unchanged") return unavailable(res);
      return res.json({ status: data });
    } catch {
      return unavailable(res);
    }
  });

  router.post("/workspaces/:brandId/trial/pilot", available, requireRecentPlatformOwner, actionLimit, async (req, res) => {
    const { trialId, expiresAt, reason } = req.body ?? {};
    const { brandId } = req.params;
    if (!validBrand(brandId) || !exactKeys(req.body, ["trialId","expiresAt","reason"]) ||
        typeof trialId !== "string" || !uuidPattern.test(trialId) || !validReason(reason) ||
        typeof expiresAt !== "string" || !timestampPattern.test(expiresAt) ||
        !validDate(expiresAt) || new Date(expiresAt).toISOString() !== expiresAt) return invalid(res);
    try {
      const { data, error } = await database().rpc("grant_platform_regional_trial_pilot", {
        p_actor: req.auth.userId, p_brand: brandId, p_trial: trialId, p_expires_at: expiresAt, p_reason: reason.trim()
      });
      if (error) return unavailable(res);
      if (data === "denied" || data === "operator_unavailable") return denied(res);
      if (data === "invalid_grant") return invalid(res);
      if (data === "trial_unavailable") return res.status(409).json({ error: "platform_trial_unavailable" });
      if (data !== "granted" && data !== "already_granted") return unavailable(res);
      return res.status(data === "granted" ? 201 : 200).json({ status: data });
    } catch {
      return unavailable(res);
    }
  });
}

module.exports = { registerPlatformTrialRoutes };
