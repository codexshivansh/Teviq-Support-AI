const { verifyToken } = require("@clerk/backend");
const { isDemoAuthAllowed, isProduction } = require("../config/env");
const { reportClerkVerificationFailure } = require("../services/stagingSecurityAlert.service");

async function requireClerkAuth(req, res, next) {
  if (isDemoAuthAllowed() && req.get("x-teviq-demo-auth") === "true") {
    req.auth = {
      userId: "demo_urban_user",
      sessionType: "demo",
      brandId: "urban-demo"
    };
    return next();
  }

  const authHeader = req.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!token) {
    return res.status(401).json({
      error: "unauthorized",
      message: "Authentication is required."
    });
  }

  const clerkSecretKey = process.env.CLERK_SECRET_KEY;
  const billingTest = !isProduction() && process.env.BILLING_TEST_ENABLED === "true";
  if (!clerkSecretKey || (billingTest && !clerkSecretKey.startsWith("sk_test_"))) {
    return res.status(503).json({
      error: "auth_not_configured",
      message: "Dashboard authentication is not configured."
    });
  }

  try {
    const payload = await verifyToken(token, {
      secretKey: clerkSecretKey
    });

    req.auth = {
      userId: payload.sub,
      sessionId: payload.sid,
      sessionType: "clerk",
      claims: payload
    };
    return next();
  } catch (error) {
    console.error("[auth] Clerk token verification failed", {
      errorName: error?.name
    });
    void reportClerkVerificationFailure(token).then(({ status, eventId }) => {
      if (eventId) console.info("[staging-security-alert]", { status, eventId });
    });

    return res.status(401).json({
      error: "invalid_token",
      message: "Invalid or expired authentication token."
    });
  }
}

module.exports = {
  requireClerkAuth,
  isDemoAuthAllowed
};
