const { readCredential } = require("./instagramUnified.service");
const { encryptValue } = require("../../services/shopifyCredentials.service");
const connectionStore = require("./instagramConnection.store");

const REFRESH_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

async function refreshToken(accessToken) {
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", accessToken);
  const response = await fetch(url);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.access_token || !Number.isFinite(Number(body.expires_in))) {
    throw new Error("Instagram token refresh failed.");
  }
  return body;
}

async function refreshExpiringTokens({ now = new Date(), withinDays = REFRESH_WINDOW_DAYS } = {}) {
  const cutoff = new Date(now.getTime() + withinDays * DAY_MS).toISOString();
  const connections = await connectionStore.listConnectionsExpiringBefore(cutoff);
  const results = { checked: connections.length, refreshed: 0, skippedTooNew: 0, expired: 0, failed: 0 };

  for (const connection of connections) {
    const expiresAt = new Date(connection.token_expires_at).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) {
      results.expired += 1;
      await connectionStore.updateConnection(connection.brand_id, {
        status: "error",
        last_token_refresh_error: "Instagram token expired; reconnect the account."
      });
      continue;
    }

    const issuedAt = new Date(connection.token_issued_at || connection.connected_at).getTime();
    if (!Number.isFinite(issuedAt) || now.getTime() - issuedAt < DAY_MS) {
      results.skippedTooNew += 1;
      continue;
    }

    try {
      const credential = readCredential(connection);
      if (credential.loginMode === "unified") {
        // System-user tokens cannot use ig_refresh_token. Fail closed before
        // expiry; reconnect through owner consent instead of minting new access.
        await connectionStore.updateConnection(connection.brand_id, { status: "error",
          last_token_refresh_error: "Instagram Unified Login token needs owner reconnection." });
        results.failed += 1;
        continue;
      }
      const tokenData = await refreshToken(credential.accessToken);
      const updatedAt = new Date(now.getTime()).toISOString();
      await connectionStore.updateConnection(connection.brand_id, {
        access_token_encrypted: JSON.stringify(encryptValue(tokenData.access_token)),
        token_issued_at: updatedAt,
        token_expires_at: new Date(now.getTime() + Number(tokenData.expires_in) * 1000).toISOString(),
        last_token_refresh_at: updatedAt,
        last_token_refresh_error: null,
        status: "active"
      });
      results.refreshed += 1;
    } catch {
      results.failed += 1;
      await connectionStore.updateConnection(connection.brand_id, {
        last_token_refresh_error: "Instagram token refresh failed."
      }).catch(() => {});
      console.error("[instagram-token-refresh] Refresh failed.");
    }
  }

  return results;
}

module.exports = { REFRESH_WINDOW_DAYS, refreshExpiringTokens };
