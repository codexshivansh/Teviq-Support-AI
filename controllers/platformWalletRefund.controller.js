const { rateLimit } = require("express-rate-limit");
const { requireRecentPlatformOwner, requireRecentPlatformMfa } = require("../middleware/platformTeam.middleware");
const wallet = require("../services/walletRecharge.service");
const { readScopedWalletRefund, reverseScopedFullRefund } = require("../services/walletRefundReview.service");

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const paymentPattern = /^pay_[A-Za-z0-9]{1,100}$/;
const brandPattern = /^[A-Za-z0-9_-]{1,200}$/;
const reviewStates = new Set(["provider_refund_not_full", "incomplete_processed_refunds", "review_required",
  "dispute_requires_review", "insufficient_available_credit"]);
const namePattern = /^user_[A-Za-z0-9]{1,190}$/;
const finiteTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));

function registerPlatformWalletRefundRoutes(router, { env, connect }) {
  const denied = res => res.status(403).json({ error: "wallet_refund_permission_required" });
  const unavailable = res => res.status(503).json({ error: "wallet_recharge_unavailable" });
  const invalid = res => res.status(400).json({ error: "invalid_wallet_refund_reference" });
  const missing = res => res.status(404).json({ error: "wallet_recharge_not_found" });
  const limit = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: req => req.auth.userId,
    standardHeaders: true, legacyHeaders: false });
  const db = () => connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const authorized = access => typeof access?.delegationId === "string" && idPattern.test(access.delegationId) &&
    finiteTime(access.expiresAt) && Date.parse(access.expiresAt) > Date.now();
  const scope = (req, brand) => ({ operatorUserId: req.auth.userId, brandId: brand });

  router.get("/workspace-scopes/:scopeId/wallet-refund-delegation", async (req, res) => {
    if (req.platformTeamRole !== "platform_owner") return denied(res);
    if (!idPattern.test(req.params.scopeId)) return invalid(res);
    if (!wallet.enabled(env)) return unavailable(res);
    try {
      const { data, error } = await db().rpc("read_platform_wallet_refund_delegation", {
        p_actor: req.auth.userId, p_scope: req.params.scopeId, p_brand: env.WALLET_RECHARGE_TEST_BRAND
      });
      if (error) return unavailable(res);
      if (!data) return missing(res);
      const { eligible, delegationId, expiresAt, grantedBy, grantedAt } = data;
      if (typeof eligible !== "boolean" || !finiteTime(expiresAt) || Date.parse(expiresAt) <= Date.now() ||
          (delegationId === null ? grantedBy !== null || grantedAt !== null :
            typeof delegationId !== "string" || !idPattern.test(delegationId) ||
            typeof grantedBy !== "string" || !namePattern.test(grantedBy) || !finiteTime(grantedAt))) return unavailable(res);
      return res.json({ eligible, granted: delegationId !== null, expiresAt, grantedBy, grantedAt });
    } catch {
      return unavailable(res);
    }
  });

  router.put("/workspace-scopes/:scopeId/wallet-refund-delegation", requireRecentPlatformOwner, limit, async (req, res) => {
    const { scopeId } = req.params;
    if (!idPattern.test(scopeId) || typeof req.body?.allowed !== "boolean") return invalid(res);
    if (!wallet.enabled(env)) return unavailable(res);
    try {
      const { data, error } = await db().rpc("set_platform_wallet_refund_delegation", {
        p_actor: req.auth.userId, p_scope: scopeId, p_brand: env.WALLET_RECHARGE_TEST_BRAND, p_allowed: req.body.allowed
      });
      if (error) return unavailable(res);
      if (data !== true) return denied(res);
      return res.status(204).end();
    } catch {
      return unavailable(res);
    }
  });

  router.get("/workspaces/:brandId/wallet-refund-access", async (req, res) => {
    const { brandId } = req.params;
    if (req.platformTeamRole !== "cofounder_admin") return denied(res);
    if (!wallet.enabledForBrand(brandId, env)) return missing(res);
    try {
      const access = await readScopedWalletRefund(scope(req, brandId), db());
      if (!authorized(access)) return denied(res);
      return res.json({ expiresAt: access.expiresAt });
    } catch {
      return unavailable(res);
    }
  });

  router.get("/workspaces/:brandId/wallet-refunds/lookup", limit, async (req, res) => {
    const { brandId } = req.params;
    const { reference } = req.query;
    if (req.platformTeamRole !== "cofounder_admin") return denied(res);
    if (!wallet.enabledForBrand(brandId, env)) return missing(res);
    if (typeof reference !== "string" || !(idPattern.test(reference) || paymentPattern.test(reference))) return invalid(res);
    try {
      const target = await readScopedWalletRefund({ ...scope(req, brandId), reference }, db());
      if (target?.status === "not_found") return missing(res);
      if (!authorized(target)) return denied(res);
      const { rechargeId, totalPaise, currency, refundReversed, reviewRequired, expiresAt } = target;
      if (target.brandId !== brandId || typeof rechargeId !== "string" || !idPattern.test(rechargeId) ||
          currency !== "INR" || typeof totalPaise !== "string" || !/^[1-9][0-9]{0,17}$/.test(totalPaise) ||
          typeof refundReversed !== "boolean" || typeof reviewRequired !== "boolean") return unavailable(res);
      return res.json({ rechargeId, totalPaise, currency, refundReversed, reviewRequired, expiresAt });
    } catch {
      return unavailable(res);
    }
  });

  router.post("/workspaces/:brandId/wallet-refunds/:rechargeId/reconcile",
    requireRecentPlatformMfa, limit, async (req, res) => {
      if (req.platformTeamRole !== "cofounder_admin") return denied(res);
      const { brandId, rechargeId } = req.params;
      if (!brandPattern.test(brandId) || !idPattern.test(rechargeId) || Object.keys(req.body ?? {}).length) return invalid(res);
      if (!wallet.enabledForBrand(brandId, env)) return missing(res);
      try {
        const database = db();
        const { status, delegationId } = await reverseScopedFullRefund({ ...scope(req, brandId), rechargeId }, { db: database, env });
        if (status === "wallet_refund_permission_required") return denied(res);
        if (status === "not_found") return missing(res);
        if (!delegationId) return unavailable(res);
        const access = await readScopedWalletRefund({ ...scope(req, brandId), delegationId }, database);
        if (!authorized(access)) return denied(res);
        if (reviewStates.has(status)) return res.status(409).json({ error: status });
        if (status !== "reversed" && status !== "already_reversed") return unavailable(res);
        return res.json({ status });
      } catch {
        return unavailable(res);
      }
    });
}

module.exports = { registerPlatformWalletRefundRoutes };
