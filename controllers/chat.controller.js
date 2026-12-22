const { processMessage } = require("../brain/supportBrain");
const { getBrandById } = require("../services/brand.service");
const { resolveWidgetSession, resolvePlaygroundSession } = require("../services/widgetSession.service");
const { getConversationHandoff } = require('../services/conversationHandoff.service');
const { appendChatLog } = require('../services/analytics.service');
const { redactContactInfo } = require('../services/privacy.service');
const { createWidgetBillingAccess, isWidgetReplayPreviewTarget } = require('../services/billingAutomationAccess.service');
const { widgetReplayEnabled, createWidgetChatOperations } = require('../services/widgetChatOperation.service');

const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function normalizeMessage(message) {
  return typeof message === "string" ? message.trim() : "";
}

function normalizeBrandId(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function billingUnavailableReply() {
  return {
    reply: 'AI replies are temporarily unavailable for this workspace. Please contact the support team for help.',
    source: 'system', escalated: true, intent: 'human_support', warnings: []
  };
}

async function openWidgetSession(req, res) {
  res.set('Cache-Control', 'no-store');
  const brandId = normalizeBrandId(req.body?.brandId);
  if (!widgetReplayEnabled(process.env, brandId)) return res.status(503).json({ error: 'widget_replay_unavailable' });
  const brand = /^[a-z0-9-]+$/.test(brandId) ? await getBrandById(brandId) : null;
  if (!brand || brand.isActive === false) return res.status(403).json({ error: 'brand_unavailable' });
  const session = resolveWidgetSession(brandId, req.body?.sessionToken);
  return res.json({ sessionToken: session.token, expiresAt: session.expiresAt });
}

async function handleChat(req, res, next, { playground } = {}) {
  const startedAt = Date.now();
  let phase = 'validate';
  const durations = {};
  let phaseStartedAt = startedAt;
  const mark = (nextPhase) => {
    durations[phase] = Date.now() - phaseStartedAt;
    phase = nextPhase;
    phaseStartedAt = Date.now();
  };
  async function sendReply(send) {
    if (!playground || await playground()) return send();
  }
  try {
    const { sessionToken, message, context, requestId } = req.body || {};
    const brandId = normalizeBrandId(req.body?.brand_id || req.body?.brandId);
    const cleanMessage = normalizeMessage(message);

    if (!brandId) {
      return res.status(400).json({
        reply: "Brand is not configured for this widget.",
        source: "system",
        escalated: false,
        intent: "unknown",
        language: "english",
        sentiment: "neutral",
        warnings: ["missing_brand_id"]
      });
    }

    mark('brand');
    const brand = /^[a-z0-9-]+$/.test(brandId) ? await getBrandById(brandId) : null;
    if (!brand || brand.isActive === false) {
      return res.status(403).json({
        reply: "This support widget is not configured for the requested brand.",
        source: "system",
        escalated: false,
        intent: "unknown",
        language: "english",
        sentiment: "neutral",
        warnings: ["brand_unavailable"]
      });
    }

    if (!cleanMessage) {
      return res.status(400).json({
        reply: "Please type a message so I can help you.",
        source: "system",
        escalated: false,
        intent: "unknown",
        language: "english",
        sentiment: "neutral",
        warnings: ["missing_message"]
      });
    }

    // Public callers cannot select another customer's stored conversation ID.
    const session = playground
      ? resolvePlaygroundSession(brandId, sessionToken, req.auth)
      : resolveWidgetSession(brandId, sessionToken);
    const replayRequested = !playground && (requestId !== undefined || isWidgetReplayPreviewTarget(brandId));
    if (replayRequested) {
      res.set('Cache-Control', 'no-store');
      if (!widgetReplayEnabled(process.env, brandId)) return res.status(503).json({ error: 'widget_replay_unavailable' });
      if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
        return res.status(400).json({ error: 'invalid_widget_request_id' });
      }
      if (session.token !== sessionToken) return res.status(409).json({ error: 'widget_session_expired' });
    }
    const orderId = typeof context?.orderId === 'string' ? context.orderId.trim() : '';
    const requestContext = replayRequested ? (orderId ? { orderId } : null) : context;
    mark('handoff');
    const handoff = await getConversationHandoff({ brandId, channel: 'widget', customerId: session.customerId });
    const scope = { brandId, channel: 'widget' };
    const pauseReply = {
      reply: 'AI replies are paused while the team handles this conversation. Please use the business’s support contact for a human response.',
      source: 'system', escalated: true, intent: 'human_support', warnings: []
    };
    const sendResult = (status, body) => sendReply(() => res.status(status).json({ ...body, sessionToken: session.token }));
    let operations;
    let claim;
    if (replayRequested) {
      mark('widgetClaim');
      operations = createWidgetChatOperations();
      try {
        claim = await operations.claim({ brandId, session, requestId, message: cleanMessage, context: requestContext });
      } catch {
        return res.status(503).json({ error: 'widget_request_unavailable' });
      }
      if (claim?.state === 'erased') return res.status(409).json({ error: 'widget_session_expired' });
      if (claim?.state === 'conflict') return res.status(409).json({ error: 'widget_request_conflict' });
      if (claim?.state === 'processing') return res.status(409).json({ error: 'widget_request_processing' });
      if (claim?.state === 'completed') {
        if (handoff.paused) return await sendResult(200, pauseReply);
        try {
          const deadline = await createWidgetBillingAccess(process.env, brandId)?.deliveryDeadline(scope);
          const currentHandoff = await getConversationHandoff({ brandId, channel: 'widget', customerId: session.customerId });
          if (currentHandoff.paused) return await sendResult(200, pauseReply);
          if (deadline == null || Date.now() >= deadline) return await sendResult(200, billingUnavailableReply());
        } catch {
          return res.status(503).json({ error: 'widget_request_unavailable' });
        }
        return await sendResult(claim.status, claim.body);
      }
      if (claim?.state !== 'started' || typeof claim.id !== 'string') {
        return res.status(503).json({ error: 'widget_request_unavailable' });
      }
    }
    async function finishResult(status, body, deadline = Infinity) {
      if (claim) {
        try {
          const saved = await operations.finish({ id: claim.id, brandId, customerId: session.customerId, status, body });
          if (saved !== true) return res.status(503).json({ error: 'widget_request_unavailable' });
        } catch {
          return res.status(503).json({ error: 'widget_request_unavailable' });
        }
      }
      if (Date.now() >= deadline) return sendResult(200, billingUnavailableReply());
      return sendResult(status, body);
    }
    function logSystemReply(body) {
      return appendChatLog({ id: claim?.id, brandId, customerId: session.customerId, channel: 'widget',
        message: redactContactInfo(cleanMessage), reply: body.reply, detectedIntent: body.intent, escalated: true,
        source: 'system', knowledgeCitations: [], knowledgeConfidence: 0, isFallback: true, responseTimeMs: null });
    }
    if (handoff.paused) {
      if (playground && !(await playground())) return;
      await logSystemReply(pauseReply);
      return await finishResult(200, pauseReply);
    }
    mark('billingAdmission');
    let billingAccess;
    let unavailableStatus;
    try {
      billingAccess = createWidgetBillingAccess(process.env, playground ? undefined : brandId);
      if (billingAccess && await billingAccess.admit(scope) !== 'allowed') unavailableStatus = 200;
    } catch {
      unavailableStatus = 503;
    }
    if (unavailableStatus) {
      if (playground && !(await playground())) return;
      const body = billingUnavailableReply();
      try {
        await logSystemReply(body);
      } catch {
        return await finishResult(503, body);
      }
      return await finishResult(unavailableStatus, body);
    }
    if (playground && !(await playground())) return;
    mark('brain');
    const result = await processMessage({
      brandId,
      message: cleanMessage,
      customerId: session.customerId,
      channel: 'widget',
      playground: Boolean(playground),
      replyOperationId: claim?.id,
      context: requestContext,
      requestIp: req.ip
    });

    let sendBefore = Infinity;
    if (billingAccess) {
      mark('billingDelivery');
      if (result.limitReached) return await finishResult(200, billingUnavailableReply());
      try {
        sendBefore = await billingAccess.deliveryDeadline(scope);
        if (sendBefore === null) return await finishResult(200, billingUnavailableReply());
      } catch {
        return await finishResult(503, billingUnavailableReply());
      }
    }
    if (Date.now() >= sendBefore) return await finishResult(200, billingUnavailableReply());
    return await finishResult(result.statusCode || 200, {
      reply: result.reply,
      source: result.source,
      escalated: result.escalated,
      intent: result.intent,
      language: result.language,
      sentiment: result.sentiment,
      warnings: result.warnings || [],
      products: result.products || [],
      leadCaptured: result.leadCaptured || false
    }, sendBefore);
  } catch (error) {
    next(error);
  } finally {
    durations[phase] = Date.now() - phaseStartedAt;
    // Operational durations only: never log customer text, IDs, tokens or errors.
    console.info('[chat-timing]', JSON.stringify({ totalMs: Date.now() - startedAt, phases: durations }));
  }
}

module.exports = { handleChat, openWidgetSession };
