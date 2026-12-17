const crypto = require("crypto");
const rateLimit = require("express-rate-limit");

const schedulerProofLimit = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: true, legacyHeaders: false });

function schedulerAccess(res, next) {
  res.locals.billingScheduler = true;
  res.set("Cache-Control", "no-store");
  return next();
}

async function claimSchedulerProof(req, res, next, proof) {
  try {
    const { db } = require("../services/subscriptionBilling.service").dependencies();
    const { data, error } = await db.rpc("claim_billing_test_scheduler_dispatch", { p_route: req.path, p_proof: proof });
    if (error) throw error;
    if (data === true) return schedulerAccess(res, next);
  } catch {
    res.set("Cache-Control", "no-store");
    return res.status(503).json({ message: "Billing scheduler could not verify the request." });
  }
  return res.sendStatus(401);
}

function matchesSecret(provided, expected) {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

// Protects internal, cron-triggered endpoints. Independent of
// requireClerkAuth/requireBrandAccess — there is no demo-auth bypass here,
// since this endpoint has real side effects (sending SMS). Uses a
// constant-time comparison so response timing can't be used to guess the
// secret byte-by-byte.
function requireInternalCronSecret(req, res, next) {
  const expected = process.env.INTERNAL_CRON_SECRET || "";
  const authHeader = req.get("authorization") || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const billingEndpoint = (req.method === "POST" && ["/reconcile-billing", "/reconcile-wallet"].includes(req.path)) ||
    (req.method === "GET" && req.path === "/billing-issues");
  const billingSecret = process.env.BILLING_TEST_INTERNAL_CRON_SECRET || "";
  const isolatedBilling = billingEndpoint && process.env.NODE_ENV === "staging" &&
      process.env.BILLING_TEST_ENABLED === "true" && process.env.AI_TRIAL_METERING_ENABLED === "true" &&
      process.env.SUPABASE_URL?.replace(/\/$/, "") === "https://eqhuiejxacgjmgrbubgw.supabase.co";
  if (isolatedBilling && /^[a-f0-9]{64}$/.test(billingSecret) && billingSecret !== expected &&
      matchesSecret(provided, billingSecret)) {
    return schedulerAccess(res, next);
  }
  const proof = req.get("x-teviq-cron-proof") || "";
  if (isolatedBilling && !authHeader && /^[a-f0-9]{64}$/.test(proof)) {
    return schedulerProofLimit(req, res, () => claimSchedulerProof(req, res, next, proof));
  }

  if (!expected) {
    console.error("[internalCron] INTERNAL_CRON_SECRET is not configured — rejecting all requests.");
    return res.status(503).json({
      error: "internal_cron_not_configured",
      message: "Internal cron secret is not configured."
    });
  }

  if (!matchesSecret(provided, expected)) {
    return res.status(401).json({
      error: "unauthorized",
      message: "Invalid or missing internal cron secret."
    });
  }

  return next();
}

module.exports = { requireInternalCronSecret };
