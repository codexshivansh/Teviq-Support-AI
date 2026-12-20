const { manualReplyReservationsEnabled, dispatchWorkspaceManualReply } = require("../services/workspaceManualReply.service");
const { disconnectWorkspaceTeamChannel } = require("../services/workspaceChannelOwnership.service");
const { isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");
const connectionStore = require("../integrations/instagram/instagramConnection.store");
const instagramOAuthService = require("../integrations/instagram/instagramOAuth.service");
const { decryptValue } = require("../services/shopifyCredentials.service");
const { sendInstagramMessage } = require("../services/instagram.service");
const { appendChatLog } = require("../services/analytics.service");
const { getBrandOrRespond } = require("./helpers/brandLookup");
const { getLastInboundMessageTimestamp, isReplyWindowOpen } = require("../services/customerReplyWindow.service");

function requireInteractiveClerkSession(req, res) {
  // Connecting or disconnecting a third-party account is never allowed from
  // the local demo session, even in non-production environments.
  if (req.auth?.sessionType !== "clerk") {
    res.status(401).json({
      error: "real_session_required",
      message: "Sign in with your Teviq account before connecting Instagram."
    });
    return false;
  }
  return true;
}

async function getStatus(req, res) {
  const brand = await getBrandOrRespond(req, res);
  if (!brand) return;
  const connection = await connectionStore.getConnectionByBrandId(brand.brandId);
  return res.json({
    provider: "instagram",
    brandId: brand.brandId,
    connected: connection?.status === "active",
    oauthConfigured: instagramOAuthService.isInstagramOauthConfigured(),
    connection: connectionStore.toPublicConnection(connection)
  });
}

async function connect(req, res) {
  if (!requireInteractiveClerkSession(req, res)) return;
  const brand = await getBrandOrRespond(req, res);
  if (!brand) return;
  if (!brand.isActive) {
    return res.status(403).json({ error: "brand_inactive", message: "This brand workspace is not active." });
  }
  const result = await instagramOAuthService.beginOauth({
    brandId: brand.brandId,
    clerkUserId: req.auth.userId,
    returnPath: req.body?.returnPath
  });
  return res.json({ ok: true, ...result });
}

async function disconnect(req, res) {
  if (!requireInteractiveClerkSession(req, res)) return;
  const brand = await getBrandOrRespond(req, res);
  if (!brand) return;
  if (isWorkspaceTeamMode()) {
    const disconnected = await disconnectWorkspaceTeamChannel(brand.brandId, req.auth.userId, 'instagram');
    if (!disconnected) return res.status(403).json({ error: 'workspace_access_denied' });
  } else {
    await connectionStore.deleteConnection(brand.brandId);
  }
  return res.json({ ok: true, connected: false });
}

async function sendManualReply(req, res) {
  if (!requireInteractiveClerkSession(req, res)) return;
  const brand = await getBrandOrRespond(req, res);
  if (!brand) return;
  const customerId = String(req.body?.customerId || "").trim();
  const text = String(req.body?.text || "").trim();
  if (!customerId || !text || text.length > 1000) {
    return res.status(400).json({
      ok: false,
      error: "invalid_request",
      message: "customerId and a message of 1–1000 characters are required."
    });
  }

  const connection = await connectionStore.getConnectionByBrandId(brand.brandId);
  if (!connection || connection.status !== "active") {
    return res.status(404).json({ ok: false, error: "instagram_not_connected", message: "No active Instagram connection was found for this workspace." });
  }

  const lastInboundAt = await getLastInboundMessageTimestamp({ brandId: brand.brandId, customerId, channel: "instagram" });
  if (!isReplyWindowOpen(lastInboundAt)) {
    return res.status(422).json({
      ok: false,
      error: "window_expired",
      message: "Instagram's customer reply window is closed. Wait for the customer to message again before replying."
    });
  }

  const accessToken = decryptValue(connection.access_token_encrypted);
  const verifyTeamAccess = isWorkspaceTeamMode();
  const send = () => sendInstagramMessage({
    instagramAccountId: connection.instagram_user_id, to: customerId, text, accessToken
  });
  const messageIdFrom = (result) => result?.message_id || result?.message?.mid || result?.messageId || null;
  let providerMessageId;
  const reservedSend = manualReplyReservationsEnabled();
  const reviewEventId = verifyTeamAccess ? req.body?.reviewEventId : undefined;
  if (reviewEventId !== undefined && !reservedSend) {
    return res.status(503).json({ error: 'reply_reservation_unavailable', message: 'Delivery review replies are unavailable.' });
  }
  if (reservedSend) {
    try {
      const result = await dispatchWorkspaceManualReply({
        brandId: brand.brandId, channel: "instagram", customerId, actorId: req.auth.userId,
        requestId: req.body?.requestId, reviewEventId, reviewAccountId: String(connection.instagram_user_id || ""), text, send, messageIdFrom
      });
      if (result.replayed) return res.json({ ok: true, messageId: result.messageId, replayed: true });
      providerMessageId = result.messageId;
    } catch (error) {
      return res.status(error.statusCode || 503).json({
        ok: false, error: error.code || 'reply_reservation_unavailable', message: error.message
      });
    }
  } else {
    const handoff = await require('../services/conversationHandoff.service').setConversationHandoff({
      brandId: verifyTeamAccess ? req.params.brandId : brand.brandId,
      channel: 'instagram', customerId, actorId: req.auth.userId, paused: true
    }, { verifyTeamAccess, manualReply: true });
    if (verifyTeamAccess && !handoff) return res.status(403).json({ error: 'workspace_access_denied' });
    providerMessageId = messageIdFrom(await send());
  }
  if (providerMessageId) await require('../services/channelMessageInbox.service').recordProviderMessageAccepted({
    channel: 'instagram', accountId: connection.instagram_user_id, messageId: providerMessageId, brandId: brand.brandId, customerId
  }).catch(() => {});

  try {
    if (!reservedSend) await appendChatLog({
      brandId: brand.brandId,
      customerId,
      channel: "instagram",
      message: "",
      reply: text,
      detectedIntent: "human_reply",
      escalated: false,
      source: "human_agent",
      knowledgeCitations: [],
      knowledgeConfidence: 0,
      isFallback: false,
      responseTimeMs: null,
      providerMessageId,
      ...(verifyTeamAccess ? { actorUserId: req.auth.userId } : {})
    });
  } catch (logError) {
    console.error("[instagram] Manual reply sent but transcript logging failed.", {
      brandId: brand.brandId,
      code: logError.code,
      message: logError.message
    });
  }

  return res.json({ ok: true, messageId: providerMessageId });
}

async function oauthCallback(req, res) {
  let redirect;
  try {
    const result = await instagramOAuthService.completeOauth(req.query);
    redirect = instagramOAuthService.buildDashboardRedirect(result.returnPath, {
      instagram: "connected"
    });
  } catch (error) {
    console.error("[instagram-oauth] Callback failed", { code: error.code, message: error.message });
    redirect = instagramOAuthService.buildDashboardRedirect(error.returnPath, {
      instagram: "error",
      code: error.code || "instagram_connection_failed"
    });
  }
  if (!redirect) return res.status(503).json({ error: "instagram_oauth_not_configured" });
  return res.redirect(303, redirect);
}

module.exports = { connect, disconnect, getStatus, oauthCallback, sendManualReply };
