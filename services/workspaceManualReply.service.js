const { createClient } = require("@supabase/supabase-js");
const { createHmac } = require("node:crypto");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");
const { isRegionalMetaQaOnly, isReadyRegionalMetaTarget, regionalIndiaMetaQaWorkspace } = require('./regionalMetaGroq.service');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const labels = {
  dispatching: "This reply is still being checked. Wait before retrying.",
  uncertain: "Delivery could not be confirmed. Check the conversation before sending again.",
  request_conflict: "This reply request was already used for a different message.",
  conversation_busy: "Another teammate is sending a reply. Refresh the conversation before retrying.",
  review_state_changed: "This delivery review changed. Refresh before taking another action.",
  review_reply_already_attempted: "A reply was already attempted for this review. Check the provider conversation before marking it handled."
};

function manualReplyReservationsEnabled(env = process.env) {
  return isWorkspaceTeamMode(env) && env.WORKSPACE_MANUAL_REPLY_RESERVATIONS_ENABLED === "true";
}

function isIndiaQaMetaManualReply(brandId, env = process.env) {
  return isRegionalMetaQaOnly(env) && brandId === regionalIndiaMetaQaWorkspace;
}

function indiaQaMetaManualReplyEnabled(brandId, env = process.env) {
  return isIndiaQaMetaManualReply(brandId, env) && isReadyRegionalMetaTarget(brandId, env) &&
    manualReplyReservationsEnabled(env);
}

function dispatchError(code, statusCode) {
  return Object.assign(new Error(labels[code] || "Could not verify the reply request."), { code, statusCode });
}

async function dispatchWorkspaceManualReply({ brandId, channel, customerId, actorId, requestId, reviewEventId, reviewAccountId, text, send, messageIdFrom },
  { env = process.env, connect = createClient } = {}) {
  if (typeof requestId !== "string" || !uuid.test(requestId)) throw dispatchError("invalid_reply_request", 400);
  if (typeof text !== "string" || !text.trim() || text.length > 4096) throw dispatchError("invalid_reply_request", 400);
  const indiaQa = isIndiaQaMetaManualReply(brandId, env);
  if (reviewEventId !== undefined &&
    (typeof reviewEventId !== "string" || !/^[1-9][0-9]{0,18}$/.test(reviewEventId)
      || BigInt(reviewEventId) > 9223372036854775807n)) {
    throw dispatchError("invalid_reply_request", 400);
  }
  if ((indiaQa || reviewEventId !== undefined) &&
      (typeof reviewAccountId !== "string" || !reviewAccountId.trim() || reviewAccountId.length > 200)) {
    throw dispatchError("invalid_reply_request", 400);
  }
  const key = env.WORKSPACE_MANUAL_REPLY_HASH_KEY;
  if (!manualReplyReservationsEnabled(env) || !isBillingTestDatabaseConfigured(env, { allowLoopback: true }) ||
      !env.SUPABASE_SERVICE_ROLE_KEY || !key || key.length < 32 ||
      (indiaQa && !indiaQaMetaManualReplyEnabled(brandId, env))) {
    throw dispatchError("reply_reservation_unavailable", 503);
  }
  const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const content = [brandId, channel, customerId, text];
  if (indiaQa) content.push(reviewAccountId);
  const contentHash = createHmac("sha256", key).update(JSON.stringify(content)).digest("hex");
  const scope = {
    p_brand: brandId, p_channel: channel, p_customer: customerId,
    p_actor: actorId, p_request: requestId, p_content_hash: contentHash
  };
  let claimed;
  if (indiaQa) {
    claimed = await db.rpc('claim_india_qa_meta_manual_reply', {
      ...scope, p_account: reviewAccountId, p_event: reviewEventId ?? null
    });
  } else if (reviewEventId !== undefined) {
    claimed = await db.rpc("claim_workspace_delivery_review_reply", { ...scope, p_event: reviewEventId, p_account: reviewAccountId });
  } else {
    claimed = await db.rpc("claim_workspace_manual_reply", scope);
  }
  if (claimed.error) throw dispatchError("reply_reservation_unavailable", 503);
  if (!claimed.data) throw dispatchError("workspace_access_denied", 403);
  if (claimed.data.status === "accepted") return { messageId: claimed.data.messageId, replayed: true };
  if (claimed.data.status !== "claimed") throw dispatchError(claimed.data.status, 409);

  function finish(messageId) {
    return db.rpc("finish_workspace_manual_reply", {
      p_brand: brandId, p_request: requestId, p_actor: actorId, p_message_id: messageId, p_text: messageId ? text : null
    });
  }

  if (indiaQa) {
    const authorized = await db.rpc('authorize_india_qa_meta_manual_reply_send', {
      ...scope, p_account: reviewAccountId
    }).catch(() => null);
    const sendBefore = Date.parse(authorized?.data);
    if (!authorized || authorized.error || !Number.isFinite(sendBefore) || Date.now() >= sendBefore) {
      await finish(null).catch(() => {});
      throw dispatchError("reply_reservation_unavailable", 503);
    }
  }

  let messageId;
  try {
    messageId = messageIdFrom(await send());
  } catch {
    await finish(null).catch(() => {});
    throw dispatchError("uncertain", 409);
  }
  if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 250) {
    await finish(null).catch(() => {});
    throw dispatchError("uncertain", 409);
  }
  let confirmed = await finish(messageId).catch(() => null);
  if (!confirmed || confirmed.error) confirmed = await finish(messageId).catch(() => null);
  if (confirmed?.error || confirmed?.data !== true) throw dispatchError("uncertain", 409);
  return { messageId, replayed: false };
}

module.exports = { manualReplyReservationsEnabled, dispatchWorkspaceManualReply,
  isIndiaQaMetaManualReply, indiaQaMetaManualReplyEnabled };
