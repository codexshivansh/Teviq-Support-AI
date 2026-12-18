function getNodeEnv() {
  return process.env.NODE_ENV || "development";
}

function isProduction() {
  return getNodeEnv() === "production";
}

function isDemoAuthAllowed() {
  return !isProduction() &&
    process.env.BILLING_TEST_ENABLED !== "true" &&
    process.env.ENABLE_DEMO_LOGIN !== "false";
}

function getAllowedOrigins() {
  return Array.from(new Set((process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)));
}

function isBillingTestDatabaseConfigured(env = process.env, { allowLoopback = false } = {}) {
  try {
    const database = new URL(env.SUPABASE_URL);
    if (database.username || database.password || database.pathname !== "/" || database.search || database.hash) return false;
    if (allowLoopback && env.NODE_ENV === "test" && ["127.0.0.1", "localhost", "[::1]"].includes(database.hostname)) {
      return ["http:", "https:"].includes(database.protocol);
    }
    const expected = new URL(env.ISOLATED_TEST_SUPABASE_URL);
    const production = new URL(env.PRODUCTION_SUPABASE_URL);
    return database.protocol === "https:" && database.href === expected.href &&
      production.protocol === "https:" && !production.username && !production.password &&
      production.pathname === "/" && !production.search && !production.hash &&
      database.origin !== production.origin &&
      database.origin !== "https://apiqffvbwumuwgiutexr.supabase.co";
  } catch {
    return false;
  }
}

function validateEnv() {
  if (!isProduction() && process.env.BILLING_TEST_ENABLED === "true" && !isBillingTestDatabaseConfigured(process.env, { allowLoopback: true })) {
    throw new Error("Billing test mode requires an isolated Supabase database.");
  }

  if (!process.env.GROQ_API_KEY) {
    console.warn("[env] GROQ_API_KEY is missing. AI replies will use local safe fallbacks.");
  }

  if (isProduction() && getAllowedOrigins().length === 0) {
    console.warn(
      "[env] ALLOWED_ORIGINS is missing in production. Browser requests will be blocked by CORS."
    );
  }

  if (isProduction() && !process.env.CLERK_SECRET_KEY) {
    console.warn(
      "[env] CLERK_SECRET_KEY is missing in production. Protected dashboard APIs will reject requests."
    );
  }

  if (!process.env.SUPABASE_URL) {
    console.warn("[env] SUPABASE_URL is missing. Brand lookup will be unavailable.");
  }

  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.warn("[env] SUPABASE_SERVICE_ROLE_KEY is missing. Brand lookup will be unavailable.");
  }

  if (
    process.env.SUPABASE_KNOWLEDGE_BUCKET &&
    !/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(process.env.SUPABASE_KNOWLEDGE_BUCKET)
  ) {
    console.warn(
      "[env] SUPABASE_KNOWLEDGE_BUCKET is invalid. Knowledge uploads will be unavailable."
    );
  }

  if (isProduction() && (!process.env.SHOPIFY_CLIENT_ID || !process.env.SHOPIFY_CLIENT_SECRET)) {
    console.warn(
      "[env] SHOPIFY_CLIENT_ID or SHOPIFY_CLIENT_SECRET is missing. Shopify OAuth connections will be unavailable."
    );
  }

  if (isProduction() && !process.env.SHOPIFY_CREDENTIALS_SECRET) {
    console.warn(
      "[env] SHOPIFY_CREDENTIALS_SECRET is missing. Configure a dedicated encryption secret before connecting stores."
    );
  }

  if (isDemoAuthAllowed()) {
    console.warn("[env] Demo login bypass is enabled for non-production dashboard presentations.");
  }
}

function workspaceTransferEnabled(env = process.env, brandId) {
  if (env.NODE_ENV === "production" || env.WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED !== "true") return false;
  const scope = env.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND;
  return scope === undefined || (/^[a-z0-9-]{1,60}$/.test(scope) && (brandId === undefined || brandId === scope));
}

module.exports = { getNodeEnv, isProduction, isDemoAuthAllowed, getAllowedOrigins, isBillingTestDatabaseConfigured, workspaceTransferEnabled, validateEnv };
