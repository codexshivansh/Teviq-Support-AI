const { isWorkspaceTeamMode } = require("../../middleware/workspacePermission.middleware");
const { assertCanConnectWorkspaceChannel, connectWorkspaceTeamChannel } = require("../../services/workspaceChannelOwnership.service");
const { isBillingTestDatabaseConfigured } = require("../../config/env");
const crypto = require("node:crypto");
const { encryptValue } = require("../../services/shopifyCredentials.service");
const connectionStore = require("./instagramConnection.store");

const unified = require("./instagramUnified.service");

const REQUIRED_SCOPES = ["instagram_business_basic", "instagram_business_manage_messages"];
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const CALLBACK_PATH = "/api/instagram/oauth/callback";
const PRODUCTION_API = "https://teviq-support-ai-backend.onrender.com";
const PRODUCTION_DASHBOARD = "https://dashboard.teviq.in";
const PRODUCTION_ORIGINS = new Set([
  PRODUCTION_API, PRODUCTION_DASHBOARD, "https://teviq.in", "https://www.teviq.in",
  "https://teviq-support-ai-dashboard-ph9p.vercel.app"
]);

function isolatedOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
        url.pathname === "/" && !PRODUCTION_ORIGINS.has(url.origin)) return url.origin;
  } catch {
    return null;
  }
  return null;
}

function getInstagramConfig({ required = false } = {}) {
  const unifiedConfig = unified.isUnified() ? unified.getUnifiedConfig() : null;
  const appId = unifiedConfig ? unifiedConfig.appId : String(process.env.INSTAGRAM_APP_ID || "").trim();
  const appSecret = unifiedConfig ? unifiedConfig.appSecret : String(process.env.INSTAGRAM_APP_SECRET || "").trim();
  const staging = process.env.NODE_ENV === "staging";
  const stagingApi = staging ? isolatedOrigin(process.env.ISOLATED_TEST_BACKEND_URL) : null;
  const stagingDashboard = staging ? isolatedOrigin(process.env.ISOLATED_TEST_DASHBOARD_URL) : null;
  const apiBaseUrl = (process.env.PUBLIC_API_URL || (staging ? stagingApi : PRODUCTION_API) || "").trim().replace(/\/$/, "");
  const dashboardUrl = (process.env.DASHBOARD_URL || (staging ? stagingDashboard : PRODUCTION_DASHBOARD) || "").trim().replace(/\/$/, "");
  const redirectUri = (process.env.INSTAGRAM_REDIRECT_URI || (apiBaseUrl ? `${apiBaseUrl}${CALLBACK_PATH}` : "")).trim();
  const hasCredentialSecret = Boolean(String(process.env.SHOPIFY_CREDENTIALS_SECRET || process.env.CLERK_SECRET_KEY || "").trim());
  const safeDashboard = !staging || Boolean(stagingDashboard && dashboardUrl === stagingDashboard);
  const isolatedStaging = !staging || (safeDashboard && stagingApi && stagingApi !== stagingDashboard &&
    apiBaseUrl === stagingApi && redirectUri === `${stagingApi}${CALLBACK_PATH}` && isBillingTestDatabaseConfigured());
  const configured = Boolean(appId && appSecret && redirectUri && hasCredentialSecret && isolatedStaging &&
    (!process.env.INSTAGRAM_LOGIN_MODE || ["instagram", "unified"].includes(process.env.INSTAGRAM_LOGIN_MODE)) &&
    (!unifiedConfig || unifiedConfig.configured));

  if (required && !configured) {
    const error = new Error("Instagram Login is not configured yet. Contact Teviq support.");
    error.statusCode = 503;
    error.code = "instagram_oauth_not_configured";
    throw error;
  }
  return { appId, appSecret, apiBaseUrl, dashboardUrl: safeDashboard ? dashboardUrl : null,
    redirectUri, hasCredentialSecret, configured, unifiedConfig };
}

function hashState(state) {
  return crypto.createHash("sha256").update(String(state)).digest("hex");
}

function safeReturnPath(value) {
  return value === "/settings" ? value : "/settings";
}

function buildDashboardRedirect(returnPath, params = {}) {
  const { dashboardUrl } = getInstagramConfig();
  if (!dashboardUrl) return null;
  const url = new URL(safeReturnPath(returnPath), `${dashboardUrl}/`);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  });
  return url.toString();
}

async function beginOauth({ brandId, clerkUserId, returnPath, expectedUsername }) {
  const username = String(expectedUsername || "").trim().replace(/^@/, "").toLowerCase();
  if (expectedUsername !== undefined && !/^[a-z0-9._]{1,30}$/.test(username)) {
    const error = new Error("Enter a valid Instagram username.");
    error.statusCode = 400;
    error.code = "instagram_invalid_username";
    throw error;
  }
  const config = getInstagramConfig({ required: true });
  if (config.unifiedConfig && brandId !== config.unifiedConfig.brandId) {
    throw Object.assign(new Error("Instagram staging workspace does not match."), { code: "instagram_workspace_mismatch", statusCode: 403 });
  }
  const state = (config.unifiedConfig ? unifiedStatePrefix(config) : "") + crypto.randomBytes(32).toString("hex");
  await connectionStore.deleteExpiredOauthStates().catch(() => {});
  await connectionStore.createOauthState({
    state_hash: hashState(state),
    brand_id: brandId,
    clerk_user_id: clerkUserId,
    return_path: safeReturnPath(returnPath),
    ...(username ? { expected_username: username } : {}),
    expires_at: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString()
  });

  const authorizationUrl = new URL(config.unifiedConfig ? "https://www.facebook.com/dialog/oauth" : "https://www.instagram.com/oauth/authorize");
  authorizationUrl.searchParams.set("client_id", config.appId);
  authorizationUrl.searchParams.set("redirect_uri", config.redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  if (config.unifiedConfig) {
    authorizationUrl.searchParams.set("config_id", config.unifiedConfig.configId);
    authorizationUrl.searchParams.set("display", "popup");
    authorizationUrl.searchParams.set("prompt", "login");
  } else authorizationUrl.searchParams.set("scope", REQUIRED_SCOPES.join(","));
  authorizationUrl.searchParams.set("state", state);
  return { authorizationUrl: authorizationUrl.toString() };
}

async function parseProviderResponse(response, operation) {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(`Instagram ${operation} failed.`);
    error.statusCode = response.status >= 500 ? 502 : 400;
    error.code = `instagram_${operation.replace(/\s+/g, "_")}_failed`;
    throw error;
  }
  return body;
}

function unifiedStatePrefix(config) {
  return "unified_" + hashState(JSON.stringify([config.appId, config.unifiedConfig.configId,
    config.unifiedConfig.brandId, config.redirectUri])) + "_";
}

async function exchangeCode(code) {
  const config = getInstagramConfig({ required: true });
  if (config.unifiedConfig) return unified.exchangeUnifiedCode(code, config.redirectUri);
  const form = new URLSearchParams({
    client_id: config.appId,
    client_secret: config.appSecret,
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
    code
  });
  const shortLived = await parseProviderResponse(await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  }), "code exchange");
  if (!shortLived?.access_token || !shortLived?.user_id) {
    const error = new Error("Instagram returned an incomplete authorization response.");
    error.statusCode = 502;
    error.code = "instagram_invalid_token_response";
    throw error;
  }

  const longLivedUrl = new URL("https://graph.instagram.com/access_token");
  longLivedUrl.searchParams.set("grant_type", "ig_exchange_token");
  longLivedUrl.searchParams.set("client_secret", config.appSecret);
  longLivedUrl.searchParams.set("access_token", shortLived.access_token);
  const longLived = await parseProviderResponse(await fetch(longLivedUrl), "long-lived token exchange");
  if (!longLived?.access_token) {
    const error = new Error("Instagram did not return a long-lived access token.");
    error.statusCode = 502;
    error.code = "instagram_invalid_token_response";
    throw error;
  }

  const profileUrl = new URL("https://graph.instagram.com/me");
  profileUrl.searchParams.set("fields", "user_id,username");
  profileUrl.searchParams.set("access_token", longLived.access_token);
  const profile = await parseProviderResponse(await fetch(profileUrl), "profile lookup");
  const instagramUserId = String(profile?.user_id || profile?.id || shortLived.user_id || "");
  if (!instagramUserId) {
    const error = new Error("Instagram profile lookup did not return an account ID.");
    error.statusCode = 502;
    error.code = "instagram_profile_missing_id";
    throw error;
  }

  return {
    instagramUserId,
    username: String(profile?.username || ""),
    accessToken: longLived.access_token,
    expiresIn: Number(longLived.expires_in) || null,
    scopes: REQUIRED_SCOPES
  };
}

async function completeOauth(query) {
  const config = getInstagramConfig({ required: true });
  const state = String(query?.state || "").trim();
  const code = String(query?.code || "").trim();
  if (!state || !code || query?.error) {
    const error = new Error("Instagram authorization was cancelled or could not be verified.");
    error.statusCode = 400;
    error.code = "instagram_invalid_oauth_callback";
    throw error;
  }

  if ((config.unifiedConfig && !state.startsWith(unifiedStatePrefix(config))) ||
      (!config.unifiedConfig && state.startsWith("unified_"))) {
    throw Object.assign(new Error("Instagram configuration changed; reconnect."), { code: "instagram_oauth_config_changed", statusCode: 400 });
  }
  const oauthState = await connectionStore.consumeOauthState(hashState(state));
  if (!oauthState) {
    const error = new Error("This Instagram connection request expired. Start again from Teviq.");
    error.statusCode = 400;
    error.code = "instagram_oauth_state_missing";
    throw error;
  }
  if (new Date(oauthState.expires_at).getTime() <= Date.now()) {
    const error = new Error("This Instagram connection request expired. Start again from Teviq.");
    error.statusCode = 400;
    error.code = "instagram_oauth_state_expired";
    error.returnPath = oauthState.return_path;
    throw error;
  }

  if (config.unifiedConfig && oauthState.brand_id !== config.unifiedConfig.brandId) {
    throw Object.assign(new Error("Instagram staging workspace does not match."), { code: "instagram_workspace_mismatch", statusCode: 403 });
  }
  try {
    await assertCanConnectWorkspaceChannel(oauthState.brand_id, oauthState.clerk_user_id);
  } catch (error) {
    error.returnPath = oauthState.return_path;
    throw error;
  }
  const authorization = await exchangeCode(code);
  if (oauthState.expected_username && authorization.username.toLowerCase() !== oauthState.expected_username) {
    const error = new Error("Approve access using the Instagram username you entered, then try again.");
    error.statusCode = 409;
    error.code = "instagram_account_mismatch";
    error.returnPath = oauthState.return_path;
    throw error;
  }
  await assertCanConnectWorkspaceChannel(oauthState.brand_id, oauthState.clerk_user_id);
  const now = new Date().toISOString();
  const payload = {
    brand_id: oauthState.brand_id,
    instagram_user_id: authorization.instagramUserId,
    username: authorization.username || null,
    access_token_encrypted: config.unifiedConfig
      ? unified.encodeUnifiedCredential(authorization, config.unifiedConfig)
      : JSON.stringify(encryptValue(authorization.accessToken)),
    scopes: authorization.scopes,
    status: "active",
    installed_by_clerk_user_id: oauthState.clerk_user_id,
    connected_at: now,
    updated_at: now,
    token_issued_at: now,
    token_expires_at: authorization.expiresIn ? new Date(Date.now() + authorization.expiresIn * 1000).toISOString() : null
  };
  const connection = isWorkspaceTeamMode()
    ? await connectWorkspaceTeamChannel(oauthState.brand_id, oauthState.clerk_user_id, "instagram", payload)
    : await connectionStore.upsertConnection(payload);

  return { connection: connectionStore.toPublicConnection(connection), returnPath: oauthState.return_path };
}

function isInstagramOauthConfigured() {
  return getInstagramConfig().configured;
}

module.exports = {
  REQUIRED_SCOPES,
  beginOauth,
  buildDashboardRedirect,
  completeOauth,
  getInstagramConfig,
  hashState,
  isInstagramOauthConfigured,
  safeReturnPath
};
