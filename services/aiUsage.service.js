const { randomUUID } = require('node:crypto');
const { configuredIndianWalletRate } = require('./walletPricing.service');
const { creditOfferEnabled } = require('./creditBillingCatalog.service');

const MODEL_PRICES_USD_PER_MILLION = {
  'openai/gpt-oss-20b': { input: 0.075, output: 0.30 }
};

function fundedUsageEnabled() {
  return process.env.AI_FUNDED_USAGE_ENABLED === 'true';
}

function meteringEnabled() {
  return process.env.AI_TRIAL_METERING_ENABLED === 'true';
}

function getConfig() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) throw new Error('AI usage store is not configured');
  return { url, key };
}

async function rest(path, options = {}) {
  const { url, key } = getConfig();
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    signal: AbortSignal.timeout(8000),
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  const data = raw ? JSON.parse(raw) : null;
  if (!response.ok) throw new Error(data?.message || `AI usage store returned ${response.status}`);
  return data;
}

function getAiCallBudget(prompt, maxCompletionTokens) {
  // A byte is a conservative upper bound for ordinary UTF-8 prompt tokenization.
  // Include the system message and output ceiling so concurrent calls reserve
  // capacity before Groq is contacted, not after it has already been billed.
  const reservedTokens = Buffer.byteLength(String(prompt || ''), 'utf8') +
    Buffer.byteLength('You are a concise e-commerce customer support assistant. Always finish the answer in 80 words or fewer.', 'utf8') +
    maxCompletionTokens + 512; // Conservative allowance for chat framing.
  const globalMaxTokens = Number(process.env.AI_TRIAL_GLOBAL_TOKENS_PER_DAY || 100000);
  if (!Number.isSafeInteger(globalMaxTokens) || globalMaxTokens < 1 || globalMaxTokens > 2147483647) {
    throw new Error('Invalid global AI token capacity');
  }
  return { reservedTokens, globalMaxTokens };
}

async function reserveAiCall({ brandId, channel = 'widget', model, prompt, maxCompletionTokens, operation, attempt }) {
  if (fundedUsageEnabled() &&
      (!meteringEnabled() || process.env.AI_WALLET_FOUNDATION_ENABLED !== 'true')) {
    throw new Error('Funded usage requires AI metering and subscription usage cycles');
  }
  if (!meteringEnabled()) return null;
  if (!brandId) throw new Error('AI usage requires a brand ID');
  const id = randomUUID();
  const { reservedTokens, globalMaxTokens } = getAiCallBudget(prompt, maxCompletionTokens);
  const funded = fundedUsageEnabled();
  const rate = funded ? configuredIndianWalletRate() : null;
  if (funded && rate === null) {
    throw new Error('Funded AI usage rate does not match the approved INR price');
  }
  const attributed = funded && operation && process.env.CREDIT_USAGE_ATTRIBUTION_TEST_ENABLED === 'true' &&
    creditOfferEnabled(process.env);
  const reserve = attributed ? 'reserve_funded_chat_usage' : funded ? 'reserve_funded_ai_usage' : 'reserve_ai_usage';
  const result = await rest(`rpc/${reserve}`, {
    method: 'POST',
    body: JSON.stringify({
      p_id: id,
      ...(funded ? { p_brand: brandId } : { p_brand_id: brandId }),
      p_channel: channel,
      p_model: model,
      ...(funded ? { p_max_tokens: reservedTokens, p_global_daily_max: globalMaxTokens, p_rate: rate }
        : { p_reserved_tokens: reservedTokens, p_global_max_tokens: globalMaxTokens }),
      ...(attributed ? { p_operation: operation.id, p_origin: operation.origin, p_attempt: attempt } : {})
    })
  });
  if (result !== 'allowed') {
    const error = new Error('AI access or usage capacity is unavailable. Please contact the support team.');
    error.code = 'ai_trial_limit';
    error.limitReason = result;
    throw error;
  }
  return { id, funded };
}

async function finishAiCall(reservation, usage, receipt) {
  if (!reservation) return;
  const total = usage?.total_tokens;
  const known = Number.isSafeInteger(total) && total >= 0 && total <= 2147483647 &&
    Number.isSafeInteger(usage?.prompt_tokens) && usage.prompt_tokens >= 0 &&
    Number.isSafeInteger(usage?.completion_tokens) && usage.completion_tokens >= 0 &&
    total === usage.prompt_tokens + usage.completion_tokens;
  const recordReceipt = reservation.funded && process.env.NODE_ENV === 'staging' &&
    process.env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' &&
    Number.isInteger(receipt?.httpStatus) && receipt.httpStatus >= 200 && receipt.httpStatus <= 599;
  const operation = recordReceipt ? 'settle_funded_groq_usage' : reservation.funded ? 'settle_funded_ai_usage' : 'finish_ai_usage';
  const body = {
    p_id: reservation.id,
    ...(reservation.funded ? { p_prompt: known ? usage.prompt_tokens : null,
      p_completion: known ? usage.completion_tokens : null, p_total: known ? total : null }
      : { p_prompt_tokens: known ? usage.prompt_tokens : null,
        p_completion_tokens: known ? usage.completion_tokens : null, p_total_tokens: known ? total : null }),
    ...(recordReceipt ? { p_request_id: receipt.requestId, p_completion_id: receipt.completionId, p_http_status: receipt.httpStatus } : {})
  };
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens;
  let costEvidence = null;
  if (recordReceipt && known && receipt.httpStatus === 200 && receipt.completionId) {
    const cachedPromptTokens = Number.isInteger(cachedTokens) && cachedTokens >= 0 && cachedTokens <= usage.prompt_tokens
      ? cachedTokens : null;
    if (receipt.responseModel || cachedPromptTokens !== null) {
      costEvidence = { p_response_model: receipt.responseModel ?? null, p_cached_prompt_tokens: cachedPromptTokens };
    }
  }
  function persist(queueRecovery) {
    const rpc = costEvidence ? 'record_funded_groq_usage_with_cost_evidence'
      : queueRecovery ? 'queue_funded_groq_receipt' : operation;
    const params = costEvidence ? { ...body, ...costEvidence, p_queue_recovery: queueRecovery } : body;
    return rest(`rpc/${rpc}`, { method: 'POST', body: JSON.stringify(params) });
  }
  let result;
  try {
    result = await persist(false);
  } catch (error) {
    // A timeout can hide a successful commit. The fallback uses the same
    // receipt and cannot charge again or start another model request.
    if (!recordReceipt || !known || receipt.httpStatus !== 200 || !receipt.completionId) throw error;
    result = await persist(true);
  }
  if (result === 'review_required') throw new Error('Groq usage exceeds its funded reservation');
  if (result === 'settlement_review_required') throw new Error('Groq settlement needs manual reconciliation');
}

function getSharedAiUsageSummary(brandId, actorId) {
  return rest('rpc/read_customer_workspace_ai_usage', {
    method: 'POST', body: JSON.stringify({ p_brand_id: brandId, p_actor: actorId })
  });
}

async function getAiUsageSummary(brandId) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const part = (type) => parts.find(item => item.type === type)?.value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  const snapshotAt = encodeURIComponent(new Date().toISOString());
  async function loadEvents() {
    const rows = [];
    for (let offset = 0; offset < 100000; offset += 500) {
      const page = await rest(`ai_usage_events?brand_id=eq.${encodeURIComponent(brandId)}&usage_day=eq.${today}&created_at=lte.${snapshotAt}&select=id,status,prompt_tokens,completion_tokens,total_tokens,reserved_tokens,channel,model&order=id.asc&limit=500&offset=${offset}`);
      rows.push(...page);
      if (page.length < 500) return rows;
    }
    throw new Error('Usage volume requires an aggregate report; partial totals are not shown.');
  }
  const [limits, events] = await Promise.all([
    rest(`ai_trial_limits?brand_id=eq.${encodeURIComponent(brandId)}&select=*`),
    loadEvents()
  ]);
  const calls = events.length;
  const tokens = events.reduce((sum, row) => sum + (row.total_tokens ?? row.reserved_tokens), 0);
  const settledTokens = events.reduce((sum, row) => sum + (row.status === 'completed' ? row.total_tokens ?? 0 : 0), 0);
  const inputTokens = events.reduce((sum, row) => sum + (row.prompt_tokens || 0), 0);
  const outputTokens = events.reduce((sum, row) => sum + (row.completion_tokens || 0), 0);
  const knownEstimatedUsd = events.reduce((sum, row) => {
    const price = MODEL_PRICES_USD_PER_MILLION[row.model];
    return price ? sum + ((row.prompt_tokens || 0) * price.input + (row.completion_tokens || 0) * price.output) / 1000000 : sum;
  }, 0);
  const hasUnknownUsage = events.some(row => row.status !== 'completed');
  const hasUnknownPricing = events.some(row => !MODEL_PRICES_USD_PER_MILLION[row.model]);
  return {
    day: today,
    meteringEnabled: meteringEnabled(),
    trial: limits[0] || null,
    calls,
    tokens,
    settledTokens,
    inputTokens,
    outputTokens,
    estimatedUsd: hasUnknownUsage || hasUnknownPricing ? null : knownEstimatedUsd,
    knownEstimatedUsd,
    hasUnknownPricing,
    hasUnknownUsage,
    remainingCalls: limits[0]?.enabled && !limits[0]?.no_cap ? Math.max(0, limits[0].max_calls_per_day - calls) : null,
    remainingTokens: limits[0]?.enabled && !limits[0]?.no_cap ? Math.max(0, limits[0].max_tokens_per_day - tokens) : null
  };
}

async function saveTrialLimit(brandId, values) {
  const rows = await rest('ai_trial_limits?on_conflict=brand_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ brand_id: brandId, ...values, updated_at: new Date().toISOString() })
  });
  return rows[0];
}

module.exports = { meteringEnabled, getAiCallBudget, reserveAiCall, finishAiCall, getAiUsageSummary, getSharedAiUsageSummary, saveTrialLimit };
