const { creditOfferEnabled } = require('./creditBillingCatalog.service');

const stageDatabase = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const regionalIndiaMetaQaWorkspace = 'teviq-billing-qa-7c1dd417ec11';
const channels = new Set(['whatsapp', 'instagram']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const providerRequestId = /^(?:req|rq)_[A-Za-z0-9_-]{6,100}$/;
const providerCompletionId = /^chatcmpl-[A-Za-z0-9_-]{6,100}$/;

function unavailable() {
  const error = new Error('AI access or usage capacity is unavailable. Please contact the support team.');
  error.code = 'ai_trial_limit';
  return error;
}

function isRegionalMetaStaging(env) {
  return env.NODE_ENV === 'staging' && env.SUPABASE_URL === stageDatabase;
}

function isRegionalMetaQaOnly(env) {
  return env.NODE_ENV === 'staging' && env.REGIONAL_INR_META_QA_RUNTIME_TEST_ENABLED === 'true';
}

function isReadyRegionalMetaTarget(brandId, env) {
  if (!isRegionalMetaStaging(env) || env.AI_TRIAL_METERING_ENABLED !== 'true' ||
    env.AI_WALLET_FOUNDATION_ENABLED !== 'true' || env.AI_FUNDED_USAGE_ENABLED !== 'true' ||
    env.REGIONAL_META_RUNTIME_TEST_ENABLED !== 'true' || typeof brandId !== 'string' ||
    !brandId || brandId === 'teviq' || env.REGIONAL_META_RUNTIME_TEST_BRAND !== brandId) return false;

  // The separately reviewed QA worker cannot rely on the shared switch for
  // legacy checkout, orders and payments. The existing India contract guard
  // pins both the isolated project and the one synthetic workspace.
  if (isRegionalMetaQaOnly(env)) {
    return env.BILLING_TEST_ENABLED === 'false' && creditOfferEnabled(env) &&
      env.WORKSPACE_TEAM_STAGING_ENABLED === 'true' && env.REGIONAL_CREDIT_CONTRACT_TEST_ENABLED === 'true' &&
      brandId === regionalIndiaMetaQaWorkspace && env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND === brandId;
  }
  return env.BILLING_TEST_ENABLED === 'true';
}

function exactUsage(usage) {
  const prompt = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  const total = usage?.total_tokens;
  if (![prompt, completion, total].every(value => Number.isInteger(value) && value >= 0 && value <= 2147483647) ||
    total !== prompt + completion) return null;
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  return {
    prompt, completion, total,
    cached: Number.isInteger(cached) && cached >= 0 && cached <= prompt ? cached : null
  };
}

function scopedClaim(scope, operation) {
  const claim = operation?.regionalMetaClaim;
  if (!claim || claim.brandId !== scope.brandId || claim.channel !== scope.channel ||
    operation.origin !== 'customer' || !channels.has(scope.channel) ||
    typeof claim.inboxId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(claim.inboxId) ||
    BigInt(claim.inboxId) > 9223372036854775807n ||
    typeof claim.workerId !== 'string' || !uuid.test(claim.workerId) ||
    typeof operation.id !== 'string' || !uuid.test(operation.id) || claim.operationId !== operation.id) return null;
  return claim;
}

// Invoke only after the persistent lane selected this scope. Every failure
// remains regional. A receipt retry never repeats admission or the HTTP POST.
async function runRegionalMetaGroq({ scope, operation, model, reservedTokens, globalDailyMax, completionLimit,
  isIncompleteReply, env = process.env }, { begin, request, finalize, now = Date.now }) {
  const claim = scopedClaim(scope, operation);
  if (!claim || scope.state !== 'enabled' || !isReadyRegionalMetaTarget(scope.brandId, env) ||
    !Number.isInteger(reservedTokens) || reservedTokens <= 0 || reservedTokens > 2147483647 ||
    !Number.isInteger(globalDailyMax) || globalDailyMax <= 0 || globalDailyMax > 2147483647) throw unavailable();

  let dispatch;
  try {
    dispatch = await begin({
      brandId: scope.brandId, channel: scope.channel, inboxId: claim.inboxId, workerId: claim.workerId,
      operationId: operation.id, model, reservedTokens, globalDailyMax
    });
  } catch {
    throw unavailable();
  }
  const deadline = typeof dispatch?.dispatchBefore === 'string' ? Date.parse(dispatch.dispatchBefore) : NaN;
  if (dispatch?.status !== 'claimed' || dispatch.reservationId !== operation.id ||
    typeof dispatch.dispatchId !== 'string' || !uuid.test(dispatch.dispatchId) ||
    !Number.isFinite(deadline) || now() >= deadline) throw unavailable();

  let response;
  try {
    response = await request(completionLimit, deadline);
  } catch {
    throw unavailable();
  }
  const { data, receipt } = response || {};
  const usage = exactUsage(data?.usage);
  if (!usage || receipt?.httpStatus !== 200 ||
    typeof receipt.requestId !== 'string' || !providerRequestId.test(receipt.requestId) ||
    typeof receipt.completionId !== 'string' || !providerCompletionId.test(receipt.completionId)) throw unavailable();

  const content = data?.choices?.[0]?.message?.content;
  const reply = typeof content === 'string' && !isIncompleteReply(content, data.choices[0].finish_reason)
    ? content.trim() : null;
  const evidence = {
    brandId: scope.brandId, reservationId: dispatch.reservationId, workerId: claim.workerId,
    dispatchId: dispatch.dispatchId, receipt, usage, reply
  };
  let result;
  try {
    result = await finalize(evidence);
  } catch {
    // An ambiguous response may hide a committed immutable receipt. Replay
    // the identical evidence once, including the text or its absence.
    try {
      result = await finalize(evidence);
    } catch {
      throw unavailable();
    }
  }
  if (!reply || !['settled', 'already_settled'].includes(result)) throw unavailable();
  return { reply, reservationId: dispatch.reservationId, dispatchId: dispatch.dispatchId };
}

async function rpc(name, body) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!isRegionalMetaStaging(process.env) || !key) throw unavailable();
  const response = await fetch(`${stageDatabase}/rest/v1/rpc/${name}`, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw unavailable();
  return JSON.parse(await response.text());
}

async function readRegionalMetaRoute(brandId) {
  if (!isRegionalMetaStaging(process.env) || !brandId) return null;
  try {
    const route = await rpc('read_staged_regional_meta_route', { p_brand: brandId });
    if (route===null && !isReadyRegionalMetaTarget(brandId, process.env)) return null;
    if (route?.brandId !== brandId || !['enabled', 'paused'].includes(route?.state) ||
      !['INR', 'USD'].includes(route.currency) || (isRegionalMetaQaOnly(process.env) && route.currency !== 'INR') ||
      typeof route.contractRequestId !== 'string' ||
      !uuid.test(route.contractRequestId)) throw unavailable();
    return route;
  } catch {
    throw unavailable();
  }
}

function beginRegionalMetaCall({ brandId, channel, inboxId, workerId, operationId, model, reservedTokens, globalDailyMax }) {
  return rpc('begin_staged_regional_meta_call', {
    p_brand: brandId, p_channel: channel, p_inbox: inboxId, p_worker: workerId, p_operation: operationId,
    p_model: model, p_reserved_tokens: reservedTokens, p_global_daily_max: globalDailyMax
  });
}

function finalizeRegionalMetaCall({ brandId, reservationId, workerId, dispatchId, receipt, usage, reply }) {
  return rpc('finalize_staged_regional_meta_call', {
    p_brand: brandId, p_reservation: reservationId, p_worker: workerId, p_dispatch: dispatchId,
    p_request: receipt.requestId, p_completion_id: receipt.completionId, p_http_status: receipt.httpStatus,
    p_prompt: usage.prompt, p_completion: usage.completion, p_total: usage.total,
    p_model: receipt.responseModel ?? null, p_cached: usage.cached, p_reply: reply
  });
}

function getWorkerMetaClaim(event) {
  const id = typeof event.id === 'string' ? event.id : Number.isSafeInteger(event.id) ? String(event.id) : null;
  return { inboxId: id, brandId: event.brand_id, channel: event.channel,
    workerId: event.worker_id, operationId: event.reply_operation_id };
}

function publishRegionalMetaReply(claim, proof) {
  return rpc('publish_staged_regional_meta_reply', {
    p_brand: claim.brandId, p_reservation: proof.reservationId, p_worker: claim.workerId,
    p_dispatch: proof.dispatchId, p_reply: proof.reply
  });
}

function claimRegionalMetaSend(claim) {
  return rpc('claim_staged_regional_meta_send', {
    p_brand: claim.brandId, p_inbox: claim.inboxId, p_worker: claim.workerId, p_operation: claim.operationId
  });
}

module.exports = { regionalIndiaMetaQaWorkspace, isRegionalMetaStaging, isRegionalMetaQaOnly, isReadyRegionalMetaTarget, runRegionalMetaGroq, readRegionalMetaRoute,
  beginRegionalMetaCall, finalizeRegionalMetaCall, getWorkerMetaClaim, publishRegionalMetaReply, claimRegionalMetaSend };
