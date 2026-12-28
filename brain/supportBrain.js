const { randomUUID } = require("node:crypto");
const { getBrandById } = require("../services/brand.service");
const { generateSupportReply } = require("../services/ai.service");
const { getConversationMemory, addConversationMessage } = require("../services/memory.service");
const { getState, setState } = require("../services/conversationState.service");
const {
  detectEscalation,
  buildEscalationReply,
  buildConfidenceEscalationReply
} = require("../services/escalation.service");
const { handleReturnFlowMessage, buildReturnReasonPrompt } = require("../services/returnFlow.service");
const { handleCancellationFlowMessage, buildCancellationReasonPrompt, buildCancellationSubmissionReply } = require("../services/cancellationFlow.service");
const { createReturnRequestRecord, findActiveRequest } = require("../services/returnRequestRecord.service");
const { createLeadRecord } = require("../services/leadRecord.service");
const { buildLeadCaptureFailureReply } = require("../services/lead.service");
const {
  getRecommendedProducts,
  buildProductFollowUpReply
} = require("../services/product.service");
const { decryptValue } = require("../services/shopifyCredentials.service");
const { fetchFulfillmentLineItems, createReturnRequest: createShopifyReturnRequest } = require("../integrations/shopify/shopifyReturns.service");
const { cancelOrder } = require("../integrations/shopify/shopifyOrderCancel.service");
const { appendChatLog } = require("../services/analytics.service");
const { redactContactInfo } = require("../services/privacy.service");
const { normalizeOrderId } = require("../services/orderReference.service");
const {
  ORDER_VERIFICATION_REQUIRED_REPLY
} = require("../integrations/shopify/shopifyOrderVerification.service");
const {
  createOrderVerificationBinding,
  matchesOrderVerificationBinding
} = require("../services/orderVerificationSession.service");
const {
  evaluatePolicySourceConflict,
  isPolicySourceConflictQuery
} = require("../services/policyConflict.service");
const { analyzeConversation } = require("./conversationAnalyzer");
const { detectIntent } = require("./intentEngine");
const { isTeviqSalesBrand } = require("../services/teviqSalesScope.service");
const { extractEntities } = require("./entityExtractor");
const { buildContext } = require("./contextBuilder");
const { routeTools, ORDER_INTENTS, LEAD_CAPTURE_INTENTS } = require("./toolRouter");
const { validateResponse } = require("./responseValidator");
const { retrieveKnowledge } = require("../knowledge/retrieval.service");
const { resolveStructuredFaq } = require("../services/structuredFaqResolver.service");

const CONVERSATION_STATE_STALE_MS = 10 * 60 * 1000; // 10 minutes
const ORDER_VERIFICATION_TTL_MS = 10 * 60 * 1000;
const ORDER_VERIFICATION_LOCK_MS = 15 * 60 * 1000;
const ORDER_VERIFICATION_MAX_ATTEMPTS = 5;

function buildSimpleReplyResult({ reply, escalated, intent, analysis, products }) {
  return {
    reply,
    source: "system",
    escalated,
    intent,
    products: products || [],
    language: analysis.language,
    sentiment: analysis.sentiment,
    warnings: []
  };
}

async function reverifyExpiredOrderAction({
  brandId,
  customerId,
  channel,
  requestIp,
  context,
  message,
  intent,
  analysis,
  startTime
}) {
  if (!context?.requiresVerification) return null;

  const expiresAt = Number(new Date(context.expiresAt).getTime());
  const bindingMatches = matchesOrderVerificationBinding(context.sessionBinding, {
    brandId,
    customerId,
    channel,
    requestIp
  });

  if (expiresAt > Date.now() && bindingMatches) return null;

  const orderReference = context.orderReference || context.orderId;
  await setState(brandId, customerId, channel, "collecting_order_contact", {
    pendingIntent: intent,
    orderId: orderReference,
    attempts: 0
  });

  const storedMessage = redactContactInfo(message);
  addConversationMessage(brandId, customerId, "user", storedMessage, channel);
  addConversationMessage(brandId, customerId, "assistant", ORDER_VERIFICATION_REQUIRED_REPLY, channel);

  try {
    await appendChatLog({
      brandId,
      customerId,
      channel,
      message: storedMessage,
      detectedIntent: intent,
      escalated: false,
      source: "system",
      reply: ORDER_VERIFICATION_REQUIRED_REPLY,
      knowledgeCitations: [],
      knowledgeConfidence: 0,
      isFallback: false,
      responseTimeMs: Date.now() - startTime
    });
  } catch (error) {
    console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
  }

  return buildSimpleReplyResult({
    reply: ORDER_VERIFICATION_REQUIRED_REPLY,
    escalated: false,
    intent,
    analysis
  });
}

// Handles a message that arrives while the customer is mid-return-flow
// (conversation_states.state === "checking_return"). Hard escalation always
// takes priority over the flow itself. Everything else is delegated to the
// pure decision function in returnFlow.service.js; this function is only
// responsible for the I/O (state writes, Shopify call, return_requests row).
async function handleCheckingReturnState({ brand, brandId, customerId, channel, requestIp, message, context, analysis, startTime }) {
  const storedMessage = redactContactInfo(message);
  const hardEscalation = detectEscalation(message, brand);
  if (hardEscalation.escalated) {
    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state after escalation for ${brandId}:${customerId}: ${error.message}`);
    }
    const escalationReply = buildEscalationReply(brand);
    addConversationMessage(brandId, customerId, "user", storedMessage, channel);
    addConversationMessage(brandId, customerId, "assistant", escalationReply, channel);
    try {
      await appendChatLog({
        brandId,
        customerId,
        channel,
        message: storedMessage,
        detectedIntent: "escalation",
        escalated: true,
        source: "system",
        reply: escalationReply,
        knowledgeCitations: [],
        knowledgeConfidence: 0,
        isFallback: false,
        responseTimeMs: Date.now() - startTime
      });
    } catch (error) {
      console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
    }
    return buildSimpleReplyResult({ reply: escalationReply, escalated: true, intent: "escalation", analysis });
  }

  const reverificationReply = await reverifyExpiredOrderAction({
    brandId,
    customerId,
    channel,
    requestIp,
    context,
    message,
    intent: "return_exchange",
    analysis,
    startTime
  });
  if (reverificationReply) return reverificationReply;

  const flowResult = handleReturnFlowMessage({ context, message });
  let finalReply = flowResult.reply;

  if (flowResult.action === "ask_confirmation") {
    try {
      await setState(brandId, customerId, channel, "checking_return", flowResult.nextContext);
    } catch (error) {
      console.error(`[BRAIN] Failed to persist checking_return state for ${brandId}:${customerId}: ${error.message}`);
    }
  } else if (flowResult.action === "declined" || flowResult.action === "reset") {
    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state for ${brandId}:${customerId}: ${error.message}`);
    }
  } else if (flowResult.action === "ambiguous") {
    // Deliberately do not touch state — give the customer another chance to
    // answer the same question.
  } else if (flowResult.action === "confirmed") {
    const orderId = context?.orderId;
    const reason = context?.reason;
    let status = "pending";
    let shopifyReturnId = null;
    let shopifyError = null;

    if (brand.shopifyStoreUrl && brand.shopifyTokenEncrypted) {
      try {
        const accessToken = decryptValue(brand.shopifyTokenEncrypted);
        const { fulfillmentLineItems } = await fetchFulfillmentLineItems({
          storeHost: brand.shopifyStoreUrl,
          accessToken,
          orderId
        });
        const submission = await createShopifyReturnRequest({
          storeHost: brand.shopifyStoreUrl,
          accessToken,
          orderId,
          lineItems: fulfillmentLineItems.map((item) => ({
            fulfillmentLineItemId: item.fulfillmentLineItemId,
            quantity: item.quantity
          })),
          reasonDefinitionId: null,
          customerNote: reason
        });
        status = "shopify_submitted";
        shopifyReturnId = submission.shopifyReturnId;
      } catch (error) {
        console.error(`[BRAIN] Shopify return submission failed for ${brandId}/${orderId}: ${error.message}`);
        status = "shopify_failed";
        shopifyError = error.message;
      }
    } else {
      console.log(`[BRAIN] Shopify not connected for brand "${brandId}" — logging return request without submitting.`);
    }

    try {
      await createReturnRequestRecord({
        brandId,
        orderId,
        customerId,
        requestType: "return",
        customerNote: reason,
        status,
        shopifyReturnId,
        shopifyError
      });
    } catch (error) {
      console.error(`[BRAIN] Failed to save return_requests record for ${brandId}/${orderId}: ${error.message}`);
    }

    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state for ${brandId}:${customerId}: ${error.message}`);
    }

    finalReply =
      status === "shopify_submitted"
        ? "Aapki return request Shopify ko bhej di gayi hai. Team jald aapse contact karegi."
        : "Aapka return note kar liya gaya hai, hamari team jald aapse contact karegi.";
  }

  addConversationMessage(brandId, customerId, "user", storedMessage, channel);
  addConversationMessage(brandId, customerId, "assistant", finalReply, channel);
  try {
    await appendChatLog({
      brandId,
      customerId,
      channel,
      message: storedMessage,
      detectedIntent: "return_exchange",
      escalated: false,
      source: "system",
      reply: finalReply,
      knowledgeCitations: [],
      knowledgeConfidence: 0,
      isFallback: flowResult.action === "ambiguous",
      responseTimeMs: Date.now() - startTime
    });
  } catch (error) {
    console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
  }

  return buildSimpleReplyResult({ reply: finalReply, escalated: false, intent: "return_exchange", analysis });
}

// Handles a message that arrives while the customer is mid-cancellation-flow
// (conversation_states.state === "checking_cancellation"). Mirrors
// handleCheckingReturnState's shape, with two differences: (1) Option B was
// chosen for F2 — the bot calls Shopify's orderCancel directly on confirm,
// there is no Shopify-side approval-gated equivalent to lean on the way
// returnRequest provided one; (2) an idempotency check runs first, since
// orderCancel has real, immediate side effects and must not fire twice for
// the same order.
async function handleCheckingCancellationState({ brand, brandId, customerId, channel, requestIp, message, context, analysis, startTime }) {
  const storedMessage = redactContactInfo(message);
  const hardEscalation = detectEscalation(message, brand);
  if (hardEscalation.escalated) {
    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state after escalation for ${brandId}:${customerId}: ${error.message}`);
    }
    const escalationReply = buildEscalationReply(brand);
    addConversationMessage(brandId, customerId, "user", storedMessage, channel);
    addConversationMessage(brandId, customerId, "assistant", escalationReply, channel);
    try {
      await appendChatLog({
        brandId,
        customerId,
        channel,
        message: storedMessage,
        detectedIntent: "escalation",
        escalated: true,
        source: "system",
        reply: escalationReply,
        knowledgeCitations: [],
        knowledgeConfidence: 0,
        isFallback: false,
        responseTimeMs: Date.now() - startTime
      });
    } catch (error) {
      console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
    }
    return buildSimpleReplyResult({ reply: escalationReply, escalated: true, intent: "escalation", analysis });
  }

  const reverificationReply = await reverifyExpiredOrderAction({
    brandId,
    customerId,
    channel,
    requestIp,
    context,
    message,
    intent: "cancellation",
    analysis,
    startTime
  });
  if (reverificationReply) return reverificationReply;

  const flowResult = handleCancellationFlowMessage({ context, message });
  let finalReply = flowResult.reply;

  if (flowResult.action === "ask_confirmation") {
    try {
      await setState(brandId, customerId, channel, "checking_cancellation", flowResult.nextContext);
    } catch (error) {
      console.error(`[BRAIN] Failed to persist checking_cancellation state for ${brandId}:${customerId}: ${error.message}`);
    }
  } else if (flowResult.action === "declined" || flowResult.action === "reset") {
    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state for ${brandId}:${customerId}: ${error.message}`);
    }
  } else if (flowResult.action === "ambiguous") {
    // Deliberately do not touch state — give the customer another chance to
    // answer the same question.
  } else if (flowResult.action === "confirmed") {
    const orderId = context?.orderId;
    const reason = context?.reason;
    const reasonCode = context?.reasonCode || "OTHER";

    let alreadyRequested = null;
    try {
      alreadyRequested = await findActiveRequest({ brandId, orderId, requestType: "cancellation" });
    } catch (error) {
      console.error(`[BRAIN] Idempotency check failed for cancellation ${brandId}/${orderId}: ${error.message}`);
    }

    if (alreadyRequested) {
      try {
        await setState(brandId, customerId, channel, "idle", {});
      } catch (error) {
        console.error(`[BRAIN] Failed to reset conversation state for ${brandId}:${customerId}: ${error.message}`);
      }
      finalReply = "Yeh order pehle se hi cancel process mein hai — dobara request karne ki zaroorat nahi hai. Team update ke saath jald contact karegi.";
    } else {
      let status = "pending";
      let shopifyJobId = null;
      let shopifyError = null;

      if (brand.shopifyStoreUrl && brand.shopifyTokenEncrypted) {
        try {
          const accessToken = decryptValue(brand.shopifyTokenEncrypted);
          const submission = await cancelOrder({
            storeHost: brand.shopifyStoreUrl,
            accessToken,
            orderId,
            reason: reasonCode,
            restock: true,
            notifyCustomer: true
          });
          status = "shopify_submitted";
          shopifyJobId = submission.shopifyJobId;
        } catch (error) {
          console.error(`[BRAIN] Shopify order cancellation failed for ${brandId}/${orderId}: ${error.message}`);
          status = "shopify_failed";
          shopifyError = error.message;
        }
      } else {
        console.log(`[BRAIN] Shopify not connected for brand "${brandId}" — logging cancellation request without submitting.`);
      }

      try {
        await createReturnRequestRecord({
          brandId,
          orderId,
          customerId,
          requestType: "cancellation",
          reasonCode,
          customerNote: reason,
          status,
          shopifyReturnId: shopifyJobId,
          shopifyError
        });
      } catch (error) {
        console.error(`[BRAIN] Failed to save cancellation return_requests record for ${brandId}/${orderId}: ${error.message}`);
      }

      try {
        await setState(brandId, customerId, channel, "idle", {});
      } catch (error) {
        console.error(`[BRAIN] Failed to reset conversation state for ${brandId}:${customerId}: ${error.message}`);
      }

      finalReply = buildCancellationSubmissionReply(status);
    }
  }

  addConversationMessage(brandId, customerId, "user", storedMessage, channel);
  addConversationMessage(brandId, customerId, "assistant", finalReply, channel);
  try {
    await appendChatLog({
      brandId,
      customerId,
      channel,
      message: storedMessage,
      detectedIntent: "cancellation",
      escalated: false,
      source: "system",
      reply: finalReply,
      knowledgeCitations: [],
      knowledgeConfidence: 0,
      isFallback: flowResult.action === "ambiguous",
      responseTimeMs: Date.now() - startTime
    });
  } catch (error) {
    console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
  }

  return buildSimpleReplyResult({ reply: finalReply, escalated: false, intent: "cancellation", analysis });
}

// Handles a message that arrives while the customer is mid-product-narrowing
// (conversation_states.state === "narrowing_products"). The follow-up
// message (typically a budget or category detail) is combined with the
// original query and re-scored together — this is what lets "kuch achha
// suggest karo" -> "2000 ke andar" resolve as one connected request instead
// of two unrelated turns. Unlike return/cancellation, there is no confirm
// step and no Shopify side effect, so this only ever needs one round-trip
// before resetting to idle (or staying put if still ambiguous).
async function handleNarrowingProductsState({ brand, brandId, customerId, channel, message, context, analysis, startTime }) {
  const storedMessage = redactContactInfo(message);
  const hardEscalation = detectEscalation(message, brand);
  if (hardEscalation.escalated) {
    try {
      await setState(brandId, customerId, channel, "idle", {});
    } catch (error) {
      console.error(`[BRAIN] Failed to reset conversation state after escalation for ${brandId}:${customerId}: ${error.message}`);
    }
    const escalationReply = buildEscalationReply(brand);
    addConversationMessage(brandId, customerId, "user", storedMessage, channel);
    addConversationMessage(brandId, customerId, "assistant", escalationReply, channel);
    try {
      await appendChatLog({
        brandId,
        customerId,
        channel,
        message: storedMessage,
        detectedIntent: "escalation",
        escalated: true,
        source: "system",
        reply: escalationReply,
        knowledgeCitations: [],
        knowledgeConfidence: 0,
        isFallback: false,
        responseTimeMs: Date.now() - startTime
      });
    } catch (error) {
      console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
    }
    return buildSimpleReplyResult({ reply: escalationReply, escalated: true, intent: "escalation", analysis });
  }

  const combinedQuery = `${context?.originalQuery || ""} ${message}`.trim();
  const products = await getRecommendedProducts({ brandId: brand.brandId, message: combinedQuery });
  const { reply: recommendationReply, products: recommendedProducts } = buildProductFollowUpReply({
    brand,
    products,
    originalQuery: context?.originalQuery || "",
    followUpMessage: message
  });

  let finalReply;
  let finalProducts = [];
  if (recommendationReply) {
    finalReply = recommendationReply;
    finalProducts = recommendedProducts;
    try {
      await setState(brandId, customerId, channel, "narrowing_products", {
        originalQuery: combinedQuery,
        category: context?.category || null
      });
    } catch (error) {
      console.error(`[BRAIN] Failed to preserve product context for ${brandId}:${customerId}: ${error.message}`);
    }
  } else {
    // Still no keyword match and no budget — leave the state in place and
    // give the customer another chance to narrow it down.
    finalReply = "Maaf kijiye, samajh nahi aaya. Kripya category (jaise kurta, dress) ya budget bataiye taaki main sahi products suggest kar sakoon.";
  }

  addConversationMessage(brandId, customerId, "user", storedMessage, channel);
  addConversationMessage(brandId, customerId, "assistant", finalReply, channel);
  try {
    await appendChatLog({
      brandId,
      customerId,
      channel,
      message: storedMessage,
      detectedIntent: "product_recommendation",
      escalated: false,
      source: "system",
      reply: finalReply,
      knowledgeCitations: [],
      knowledgeConfidence: 0,
      isFallback: !recommendationReply,
      responseTimeMs: Date.now() - startTime
    });
  } catch (error) {
    console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
  }

  return buildSimpleReplyResult({
    reply: finalReply,
    escalated: false,
    intent: "product_recommendation",
    analysis,
    products: finalProducts
  });
}

async function processMessage({
  brandId,
  message,
  customerId = "guest",
  channel = "widget",
  replyOperationId,
  regionalMetaClaim,
  regionalWebsiteQa,
  playground = false,
  context: requestContext,
  requestIp = "unknown"
}) {
  const startTime = Date.now();
  const storedMessage = redactContactInfo(message);
  const presetOrderId =
    requestContext?.orderId && typeof requestContext.orderId === "string" ? requestContext.orderId.trim() : null;
  const brand = await getBrandById(brandId);
  if (!brand || brand.isActive === false) {
    return {
      statusCode: 403,
      reply: "This support widget is not configured for the requested brand.",
      source: "system",
      escalated: false,
      intent: "unknown",
      language: "english",
      sentiment: "neutral",
      warnings: ["brand_unavailable"]
    };
  }

  const analysis = analyzeConversation(message);
  const policyConflictQuery = isPolicySourceConflictQuery(message);
  let intent = policyConflictQuery ? "general_faq" : detectIntent(message, brand.brandId);
  if (analysis.messageType === "complaint" && intent === "unknown") {
    intent = "complaint";
  }

  const entities = extractEntities(message);

  // F7: if the host page supplied an order ID (e.g. a real order-status
  // page embedding the widget), seed it whenever the message doesn't
  // already name a different order, and treat a message with no
  // recognizable intent as an implicit order-status check — the widget
  // being embedded on an order page IS the context, so "hi" shouldn't
  // trigger the normal collecting_order_id ask.
  if (presetOrderId && !isTeviqSalesBrand(brandId)) {
    entities.orderId = entities.orderId || presetOrderId;
    if (intent === "unknown") {
      intent = "order_tracking";
    }
  }

  // Conversation-state resume: if this customer was just asked for their
  // order ID and this message supplies one, resume the intent that asked
  // for it instead of trusting a fresh classification of a bare order code
  // (which usually has no keyword for intentEngine.js to match and would
  // otherwise fall through to "unknown"). State reads/writes are best-effort
  // — a Supabase hiccup here should degrade to normal (stateless) behavior,
  // never break the chat request.
  let conversationState = { state: "idle", context: {}, updatedAt: null };
  try {
    conversationState = await getState(brandId, customerId, channel);
  } catch (error) {
    console.error(`[BRAIN] Failed to read conversation state for ${brandId}:${customerId}: ${error.message}`);
  }

  // Ignore legacy merchant-flow state created before the Teviq SaaS router.
  // Keep human contact capture, but never resume an order action in this workspace.
  if (isTeviqSalesBrand(brandId) && conversationState.state !== 'collecting_contact') {
    conversationState = { state: 'idle', context: {}, updatedAt: null };
  }

  const isConversationStateFresh =
    Boolean(conversationState.updatedAt) &&
    Date.now() - new Date(conversationState.updatedAt).getTime() < CONVERSATION_STATE_STALE_MS;

  const verificationSessionContext = { brandId, customerId, channel, requestIp };
  const stateOrderId = conversationState.context?.orderId || null;
  const typedOrderDiffers =
    entities.orderId && stateOrderId && normalizeOrderId(entities.orderId) !== normalizeOrderId(stateOrderId);
  const verificationLockActive =
    conversationState.state === "order_verification_locked" &&
    Number(new Date(conversationState.context?.lockedUntil).getTime()) > Date.now();

  if (
    verificationLockActive &&
    (intent === "unknown" || ORDER_INTENTS.includes(intent))
  ) {
    intent = conversationState.context?.pendingIntent || "order_tracking";
    entities.orderId = stateOrderId || entities.orderId;
    entities.orderVerificationLocked = true;
  } else if (
    conversationState.state === "collecting_order_contact" &&
    isConversationStateFresh &&
    stateOrderId &&
    (entities.email || entities.phone || intent === "unknown" || ORDER_INTENTS.includes(intent))
  ) {
    intent = conversationState.context?.pendingIntent || "order_tracking";
    // A newly typed order number starts a fresh verification attempt. When
    // the follow-up only contains contact details, resume the stored order.
    entities.orderId = typedOrderDiffers ? entities.orderId : stateOrderId;
  } else if (
    conversationState.state === "order_verified" &&
    Number(new Date(conversationState.context?.expiresAt).getTime()) > Date.now() &&
    matchesOrderVerificationBinding(conversationState.context?.sessionBinding, verificationSessionContext) &&
    (intent === "unknown" || ORDER_INTENTS.includes(intent))
  ) {
    const verifiedOrderId = stateOrderId;
    const requestedOrderId = entities.orderId || verifiedOrderId;
    if (normalizeOrderId(requestedOrderId) === normalizeOrderId(verifiedOrderId)) {
      intent = intent === "unknown" ? conversationState.context?.pendingIntent || "order_tracking" : intent;
      entities.orderId = verifiedOrderId;
      entities.orderVerified = true;
    }
  }

  if (conversationState.state === "checking_return" && isConversationStateFresh) {
    return handleCheckingReturnState({
      brand,
      brandId,
      customerId,
      channel,
      requestIp,
      message,
      context: conversationState.context,
      analysis,
      startTime
    });
  }

  if (conversationState.state === "checking_cancellation" && isConversationStateFresh) {
    return handleCheckingCancellationState({
      brand,
      brandId,
      customerId,
      channel,
      requestIp,
      message,
      context: conversationState.context,
      analysis,
      startTime
    });
  }

  if (
    conversationState.state === "narrowing_products" &&
    isConversationStateFresh &&
    (intent === "unknown" || intent === "product_recommendation")
  ) {
    return handleNarrowingProductsState({
      brand,
      brandId,
      customerId,
      channel,
      message,
      context: conversationState.context,
      analysis,
      startTime
    });
  }

  if (
    conversationState.state === "collecting_order_id" &&
    isConversationStateFresh &&
    entities.orderId &&
    conversationState.context?.pendingIntent &&
    (intent === "unknown" || intent === conversationState.context.pendingIntent)
  ) {
    // Only resume the stale pendingIntent when this message doesn't already
    // express something more specific on its own (e.g. a bare order code,
    // which detectIntent classifies as "unknown"). Otherwise a freshly and
    // clearly expressed intent (e.g. "return karna hai") would get silently
    // clobbered by leftover context from an unrelated earlier ask — a risk
    // that grew sharply once F7's context-seeding made entities.orderId
    // present on nearly every message, not just ones with a typed order code.
    intent = conversationState.context.pendingIntent;
  }

  // Same resume pattern as collecting_order_id, for the lead-capture flow
  // (human_support/complaint/business_enquiry): buildLeadCaptureReply() asks
  // the customer for name+phone/email, but nothing previously remembered
  // that the *next* message was the answer to that ask. A bare reply like
  // "Shivansh - 9919036696" has no keyword for intentEngine.js to match, so
  // it fell through to "unknown" and got misrouted into the low-confidence
  // knowledge fallback instead of being recognized as the contact details
  // the bot itself had just requested. Only fires when this message doesn't
  // already express something more specific on its own, same guard as above.
  if (
    conversationState.state === "collecting_contact" &&
    isConversationStateFresh &&
    conversationState.context?.pendingIntent &&
    (entities.phone || entities.email) &&
    (intent === "unknown" || intent === conversationState.context.pendingIntent ||
      (isTeviqSalesBrand(brandId) && intent === "general_faq" &&
        message.trim().split(/\s+/).length <= 8 && !/[?？]/.test(message)))
  ) {
    intent = conversationState.context.pendingIntent;
  }

  addConversationMessage(brandId, customerId, "user", storedMessage, channel);
  const memory = await getConversationMemory(brandId, customerId, channel);

  const operation = { id: replyOperationId || randomUUID(), origin: playground ? "playground" : "customer",
    ...(regionalMetaClaim ? { regionalMetaClaim } : {}),
    ...(regionalWebsiteQa ? { regionalWebsiteQa } : {}) };
  const toolResult = await routeTools({ brand, intent, entities, message, channel, operation });

  if (toolResult.allowAI && intent === "general_faq") {
    try {
      const faq = await resolveStructuredFaq({
        brandId: brand.brandId,
        message: storedMessage,
        language: analysis.language
      });
      if (faq?.answer) {
        toolResult.allowAI = false;
        toolResult.source = "system";
        toolResult.escalated = false;
        toolResult.reply = faq.answer;
      }
    } catch (error) {
      console.error(`[BRAIN] Structured FAQ lookup failed for ${brandId}: ${error.message}`);
    }
  }

  if (LEAD_CAPTURE_INTENTS.includes(intent) && toolResult.leadState?.hasContact) {
    try {
      await createLeadRecord({
        brandId,
        customerId,
        channel,
        intent,
        name: entities.name,
        email: entities.email,
        phone: entities.phone
      });
      toolResult.leadState.persisted = true;
    } catch (error) {
      console.error(`[BRAIN] Lead capture failed for ${brandId}:${customerId}: ${error.code || "lead_store_error"}`);
      toolResult.leadState.persisted = false;
      toolResult.reply = buildLeadCaptureFailureReply(brand);
    }
  }

  // Update conversation state based on this turn's outcome. If the order ID
  // was genuinely missing (not just invalid), remember which intent asked
  // for it so the next turn can resume correctly. If this turn resolved a
  // Delivered order for a return_exchange request, start the return-reason
  // flow instead of just resetting to idle — this is what lets "return
  // karna hai" (asked for order ID) -> "TVQ1001" (order resolves, eligible)
  // continue straight into "what's the reason" in one connected experience.
  // Once any other order is successfully found, reset to idle — there is no
  // further expected follow-up tied to a plain status lookup. If an order ID
  // was given but not found, deliberately do nothing: leave any existing
  // "collecting_order_id" state untouched so a corrected ID on the next turn
  // still resumes.
  try {
    const verificationStatus = toolResult.orderVerification?.status;
    const sameVerificationOrder =
      stateOrderId &&
      toolResult.orderVerification?.orderId &&
      normalizeOrderId(stateOrderId) === normalizeOrderId(toolResult.orderVerification.orderId);
    const existingAttempts = sameVerificationOrder
      ? Number(conversationState.context?.attempts || 0)
      : 0;

    if (verificationStatus === "required" || verificationStatus === "unavailable") {
      await setState(brandId, customerId, channel, "collecting_order_contact", {
        pendingIntent: intent,
        orderId: toolResult.orderVerification.orderId,
        attempts: existingAttempts
      });
    } else if (verificationStatus === "failed") {
      const attempts = existingAttempts + 1;
      if (attempts >= ORDER_VERIFICATION_MAX_ATTEMPTS) {
        await setState(brandId, customerId, channel, "order_verification_locked", {
          pendingIntent: intent,
          orderId: toolResult.orderVerification.orderId,
          attempts,
          lockedUntil: new Date(Date.now() + ORDER_VERIFICATION_LOCK_MS).toISOString()
        });
        toolResult.reply =
          "Too many verification attempts. Please wait 15 minutes before trying again, or talk to support.";
      } else {
        await setState(brandId, customerId, channel, "collecting_order_contact", {
          pendingIntent: intent,
          orderId: toolResult.orderVerification.orderId,
          attempts
        });
      }
    } else if (verificationStatus === "locked") {
      // Keep the existing cooldown state unchanged.
    } else if (ORDER_INTENTS.includes(intent) && !entities.orderId && toolResult.allowAI === false) {
      await setState(brandId, customerId, channel, "collecting_order_id", { pendingIntent: intent });
    } else if (intent === "return_exchange" && toolResult.order && toolResult.policyResult?.allowed) {
      const requiresVerification = verificationStatus === "verified";
      await setState(brandId, customerId, channel, "checking_return", {
        orderId: toolResult.order.shopifyOrderId || toolResult.order.orderId,
        orderReference: toolResult.order.orderId,
        requiresVerification,
        sessionBinding: requiresVerification ? createOrderVerificationBinding(verificationSessionContext) : null,
        expiresAt: requiresVerification
          ? new Date(Date.now() + ORDER_VERIFICATION_TTL_MS).toISOString()
          : null,
        step: "awaiting_reason"
      });
      toolResult.reply = buildReturnReasonPrompt();
    } else if (intent === "cancellation" && toolResult.order && toolResult.policyResult?.allowed) {
      const requiresVerification = verificationStatus === "verified";
      await setState(brandId, customerId, channel, "checking_cancellation", {
        orderId: toolResult.order.shopifyOrderId || toolResult.order.orderId,
        orderReference: toolResult.order.orderId,
        requiresVerification,
        sessionBinding: requiresVerification ? createOrderVerificationBinding(verificationSessionContext) : null,
        expiresAt: requiresVerification
          ? new Date(Date.now() + ORDER_VERIFICATION_TTL_MS).toISOString()
          : null,
        step: "awaiting_reason"
      });
      toolResult.reply = buildCancellationReasonPrompt();
    } else if (intent === "product_recommendation") {
      await setState(brandId, customerId, channel, "narrowing_products", {
        originalQuery: storedMessage,
        category: toolResult.detectedCategory || toolResult.products?.[0]?.category || null
      });
    } else if (verificationStatus === "verified" && toolResult.order) {
      await setState(brandId, customerId, channel, "order_verified", {
        pendingIntent: intent,
        orderId: toolResult.order.orderId,
        sessionBinding: createOrderVerificationBinding(verificationSessionContext),
        expiresAt: new Date(Date.now() + ORDER_VERIFICATION_TTL_MS).toISOString()
      });
    } else if (
      conversationState.state === "collecting_contact" &&
      !LEAD_CAPTURE_INTENTS.includes(intent)
    ) {
      await setState(brandId, customerId, channel, "idle", {});
    } else if (LEAD_CAPTURE_INTENTS.includes(intent) && toolResult.leadState) {
      // Mirrors the collecting_order_id write above: remember that we're
      // waiting on contact details so the resume block can catch the reply,
      // and clear it the moment hasContact is true (either this message
      // already had it, or a resumed collecting_contact turn just supplied it).
      const leadCaptureComplete = toolResult.leadState.hasContact && toolResult.leadState.persisted === true;
      await setState(
        brandId,
        customerId,
        channel,
        leadCaptureComplete ? "idle" : "collecting_contact",
        leadCaptureComplete ? {} : { pendingIntent: intent }
      );
    } else if (entities.orderId && toolResult.order) {
      await setState(brandId, customerId, channel, "idle", {});
    }
  } catch (error) {
    console.error(`[BRAIN] Failed to update conversation state for ${brandId}:${customerId}: ${error.message}`);
  }

  console.log("[BRAIN] Starting retrieval for brand:", brandId);
  const knowledge = toolResult.allowAI || policyConflictQuery
    ? await retrieveKnowledge({ brandId: brand.brandId, query: storedMessage, topK: 5 })
    : null;
  console.log("[BRAIN] Retrieved chunks:", knowledge?.matches?.length || 0);
  const policyConflict = evaluatePolicySourceConflict({
    message,
    knowledge,
    language: analysis.language
  });
  const context = buildContext({
    brand,
    message: storedMessage,
    customerId,
    analysis,
    intent,
    entities,
    memory,
    order: toolResult.order,
    policyResult: toolResult.policyResult,
    policyConflict,
    leadState: toolResult.leadState,
    knowledge
  });

  let reply = toolResult.reply;
  let source = toolResult.source || "system";
  let isFallback = false;
  let escalated = toolResult.escalated;
  let limitReached = toolResult.limitReached === true;

  if (policyConflict.isConflict && !policyConflict.configured) {
    reply = policyConflict.safeReply;
    source = "system";
    escalated = true;
    isFallback = true;
  } else if (
    toolResult.allowAI && isTeviqSalesBrand(brandId) && intent === 'general_faq' &&
    knowledge?.lowConfidence && memory.length <= 1 &&
    !(isConversationStateFresh && conversationState.state === 'collecting_contact') &&
    !/^(?:hi|hello|hey|namaste|thanks|thank you|नमस्ते|धन्यवाद|how are you)[!?.। ]*$/iu.test(storedMessage.trim())
  ) {
    // Evidence, not the phrasing of an initial request, determines whether
    // generation is appropriate. Preserve greetings and contextual follow-ups.
    reply = analysis.language === 'hindi'
      ? 'मेरे पास इसकी पुष्टि करने के लिए जानकारी नहीं है। आप Teviq के बारे में पूछ सकते हैं।'
      : analysis.language === 'hinglish' || /\b(?:batao|bataiye|samjhao)\b/i.test(storedMessage)
        ? 'Mere paas iski confirmed information nahi hai. Aap Teviq ke baare mein pooch sakte hain.'
        : 'I don’t have verified information about that. I can help with Teviq’s features, pricing or support.';
    source = 'system';
    isFallback = true;
  } else if (toolResult.allowAI) {
    const aiResponse = await generateSupportReply({
      brand,
      channel,
      operation,
      faqs: brand.faqs || [],
      message: storedMessage,
      customerId,
      intent,
      language: analysis.language,
      memory,
      knowledge,
      policyConflict
    });
    reply = aiResponse.reply;
    source = aiResponse.source;

    if (aiResponse.limitReached) {
      limitReached = true;
      escalated = true;
      isFallback = true;
    } else if (aiResponse.needsEscalation) {
      reply = buildConfidenceEscalationReply(brand, analysis.language);
      source = "system";
      escalated = true;
      isFallback = true;
    }
  }

  const validation = validateResponse({
    reply,
    context,
    source,
    escalated
  });

  if (validation.forceEscalation) {
    escalated = true;
    source = "system";
    isFallback = true;
  }

  addConversationMessage(brandId, customerId, "assistant", validation.finalReply, channel);

  try {
    await appendChatLog({
      id: operation.id,
      brandId,
      customerId,
      channel,
      message: storedMessage,
      detectedIntent: intent,
      escalated,
      source,
      reply: validation.finalReply,
      knowledgeCitations: knowledge?.citations || [],
      knowledgeConfidence: knowledge?.confidence || 0,
      isFallback,
      responseTimeMs: Date.now() - startTime
    });
  } catch (error) {
    console.error(`[BRAIN] Failed to write chat log for ${brandId}:${customerId}: ${error.message}`);
  }

  return {
    reply: validation.finalReply,
    source,
    escalated,
    ...(limitReached ? { limitReached } : {}),
    intent,
    language: analysis.language,
    sentiment: analysis.sentiment,
    warnings: validation.warnings,
    // Structured catalog matches behind this reply, if any — lets the widget
    // render real product cards (image, price, link) instead of parsing the
    // numbered list back out of the reply text.
    products: toolResult.products || [],
    // Lets the widget tell apart "please share your details" from "thanks,
    // noted" without guessing off the reply text — the lead-capture form
    // uses this to swap from the input form to a plain confirmation card.
    leadCaptured: Boolean(toolResult.leadState?.persisted)
  };
}

module.exports = { processMessage };
