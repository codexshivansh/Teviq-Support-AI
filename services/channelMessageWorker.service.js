const { randomUUID } = require('node:crypto');
const store = require('./channelMessageInbox.service');
const { createBillingChannelCheck, stagedFundedUsageEnabled } = require('./billingAutomationAccess.service');
const regionalMeta = require('./regionalMetaGroq.service');

function createChannelMessageWorker({ inbox = store, processMessage, whatsapp, instagram,
  getHandoff = async () => ({ paused: false }), checkAccess, fundedDispatch = false, platformRetryEnabled = false,
  regional, regionalQaOnly = false, report = console.error }) {
  let running = false;
  async function canContinue(event, scope, starting) {
    if (!checkAccess) return true;
    let outcome;
    try { outcome = await checkAccess(scope, starting); }
    catch { outcome = 'plan_access_unverified'; }
    if (outcome === 'allowed') return true;
    await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: outcome });
    return false;
  }

  async function processEvent(event) {
    const adapter = event.channel === 'whatsapp' ? whatsapp : instagram;
    try {
      if (regionalQaOnly && (!['whatsapp', 'instagram'].includes(event.channel) ||
        !regional?.isReadyRegionalMetaTarget(event.brand_id, process.env))) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'regional_reply_access_unavailable' });
        return;
      }
      // Never send an old queued reply outside the customer's messaging window.
      const age = Date.now() - Date.parse(event.event_at);
      if (!Number.isFinite(age) || age < -60000 || age >= 23 * 60 * 60 * 1000) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'reply_window_requires_review' });
        return;
      }
      let connection = await adapter.resolve(event.account_id);
      if (!connection || connection.brandId !== event.brand_id) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'connection_changed' });
        return;
      }
      const scope = { brandId: event.brand_id, channel: event.channel, customerId: event.customer_id };
      if ((await getHandoff(scope)).paused) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'human_takeover' });
        return;
      }
      const regionalRoute = regional ? await regional.readRegionalMetaRoute(event.brand_id) : null;
      const regionalClaim = regionalRoute ? regional.getWorkerMetaClaim(event) : null;
      if ((regionalQaOnly && !regionalRoute) || (regionalRoute && (regionalRoute.state !== 'enabled' ||
        event.platform_retry_scope_id != null || !regionalClaim.operationId ||
        !regional.isReadyRegionalMetaTarget(event.brand_id, process.env)))) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'regional_reply_access_unavailable' });
        return;
      }
      let reply = event.reply;
      if (!reply) {
        if (!regionalClaim && !await canContinue(event, scope, true)) return;
        const result = await processMessage({ brandId: event.brand_id, customerId: event.customer_id,
          message: event.message, channel: event.channel, replyOperationId: event.reply_operation_id || undefined,
          ...(regionalClaim ? { regionalMetaClaim: regionalClaim } : {}),
          requestIp: `${event.channel}-messaging-api` });
        if ((checkAccess || regionalClaim) && result?.limitReached) {
          await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'ai_usage_unavailable' });
          return;
        }
        reply = result?.reply;
        if (!reply) throw new Error('empty_reply');
        if (regionalClaim) {
          const proof = regionalClaim.proof;
          if (!proof || reply !== proof.reply || await regional.publishRegionalMetaReply(regionalClaim, proof) !== 'published') {
            await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'regional_reply_proof_unavailable' });
            return;
          }
        } else {
          await inbox.transitionChannelMessage(event, 'ready', { reply });
        }
      }
      // Durable fence before external delivery. Crash/timeout after this point
      // is ambiguous, so never automatically send a second copy.
      if ((await getHandoff(scope)).paused) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'human_takeover' });
        return;
      }
      // Processing can outlast the remaining reply window. Recheck immediately
      // before the durable send fence, including recovered saved replies.
      const sendAge = Date.now() - Date.parse(event.event_at);
      if (!Number.isFinite(sendAge) || sendAge < -60000 || sendAge >= 23 * 60 * 60 * 1000) {
        await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'reply_window_requires_review' });
        return;
      }
      const platformRetry = event.platform_retry_scope_id != null;
      if (regionalClaim) {
        connection = await adapter.resolve(event.account_id);
        if (!connection || connection.brandId !== event.brand_id) {
          await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'connection_changed' });
          return;
        }
        const authorized = await regional.claimRegionalMetaSend(regionalClaim);
        const deadline = typeof authorized?.sendBefore === 'string' ? Date.parse(authorized.sendBefore) : NaN;
        if (authorized?.status !== 'claimed' || !Number.isFinite(deadline) || Date.now() >= deadline ||
          typeof authorized.reply !== 'string' || authorized.reply !== reply) {
          await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'regional_send_unavailable' });
          return;
        }
        reply = authorized.reply;
      } else if (fundedDispatch || platformRetry) {
        connection = await adapter.resolve(event.account_id);
        if (!connection || connection.brandId !== event.brand_id) {
          await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'connection_changed' });
          return;
        }
        if (!fundedDispatch && !await canContinue(event, scope, false)) return;
        const sendBefore = platformRetry
          ? await inbox.authorizePlatformRetrySend(event, { fundedDispatch, platformRetryEnabled })
          : await inbox.authorizeFundedChannelSend(event);
        if (sendBefore === null) return;
        const deadline = Date.parse(sendBefore);
        if (!Number.isFinite(deadline) || Date.now() >= deadline) {
          await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'dispatch_deadline_expired' });
          return;
        }
      } else {
        if (!await canContinue(event, scope, false)) return;
        await inbox.transitionChannelMessage(event, 'sending');
      }
      const sent = await adapter.send(event, connection, reply);
      const providerMessageId = sent?.messages?.[0]?.id || sent?.message_id || null;
      if (typeof providerMessageId !== 'string' || !providerMessageId.trim()) {
        throw new Error('provider_send_receipt_missing');
      }
      await inbox.transitionChannelMessage(event, 'sent', { providerMessageId });
      await store.recordProviderMessageAccepted({ channel: event.channel, accountId: event.account_id,
        messageId: providerMessageId, brandId: event.brand_id, customerId: event.customer_id }).catch(() => {});
      await store.linkProviderMessageToLatestChatLog({ brandId: event.brand_id,
        customerId: event.customer_id, channel: event.channel, reply, messageId: providerMessageId }).catch(() => {});
    } catch (_) {
      report('[channel-inbox] Event requires reconciliation', { id: event.id, channel: event.channel });
      await inbox.transitionChannelMessage(event, 'needs_review', { errorCode: 'processing_or_delivery_uncertain' }).catch(() => {});
    }
  }

  async function drain() {
    if (running || (regionalQaOnly && !regional?.isReadyRegionalMetaTarget(
      regionalMeta.regionalIndiaMetaQaWorkspace, process.env))) return;
    running = true;
    try {
      for (let i = 0; i < 20; i++) {
        const event = await inbox.claimChannelMessage(randomUUID(), { regionalQaOnly });
        if (!event) break;
        await processEvent(event);
      }
    } catch (_) {
      report('[channel-inbox] Store unavailable; queued messages remain pending');
    } finally { running = false; }
  }
  return { drain, processEvent };
}

function startChannelMessageWorker() {
  const { processMessage } = require('../brain/supportBrain');
  const wa = require('./whatsapp.service');
  const ig = require('./instagram.service');
  const { getConversationHandoff } = require('./conversationHandoff.service');
  let checkAccess;
  if (process.env.BILLING_TEST_ENABLED === 'true' && process.env.NODE_ENV !== 'production') {
    const { createClient } = require('@supabase/supabase-js');
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    checkAccess = createBillingChannelCheck(db, process.env);
  }
  const fundedDispatch = Boolean(checkAccess) && stagedFundedUsageEnabled(process.env);
  const platformRetryEnabled = process.env.NODE_ENV === 'staging' &&
    process.env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' &&
    process.env.PLATFORM_TEAM_STAGING_ENABLED === 'true';
  const worker = createChannelMessageWorker({ processMessage, getHandoff: getConversationHandoff, checkAccess, fundedDispatch, platformRetryEnabled,
    regional: regionalMeta.isRegionalMetaStaging(process.env) ? regionalMeta : null,
    regionalQaOnly: regionalMeta.isRegionalMetaQaOnly(process.env),
    whatsapp: { resolve: wa.resolveBrandFromPhoneNumberId, send: (e, c, reply) => wa.sendWhatsAppMessage({
      phoneNumberId: e.account_id, to: e.customer_id, text: reply, accessToken: c.accessToken }) },
    instagram: { resolve: ig.resolveBrandFromInstagramAccountId, send: (e, c, reply) => ig.sendInstagramMessage({
      instagramAccountId: e.account_id, to: e.customer_id, text: reply, accessToken: c.accessToken, loginMode: c.loginMode }) }
  });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 2000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { createChannelMessageWorker, startChannelMessageWorker };
