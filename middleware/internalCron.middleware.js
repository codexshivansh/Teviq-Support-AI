const crypto = require("crypto");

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
  if (billingEndpoint && process.env.NODE_ENV === "staging" &&
      process.env.BILLING_TEST_ENABLED === "true" && process.env.AI_TRIAL_METERING_ENABLED === "true" &&
      process.env.SUPABASE_URL?.replace(/\/$/, "") === "https://eqhuiejxacgjmgrbubgw.supabase.co" &&
      /^[a-f0-9]{64}$/.test(billingSecret) && billingSecret !== expected &&
      matchesSecret(provided, billingSecret)) {
    res.locals.billingScheduler = true;
    res.set("Cache-Control", "no-store");
    return next();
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
