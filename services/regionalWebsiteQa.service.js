const { createHmac, timingSafeEqual } = require('node:crypto');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { createRegionalWebsiteRelaySession, verifyRegionalWebsiteSession, fingerprintWidgetRequest } =
  require('./widgetSession.service');

const databaseOrigin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const websiteOrigin = 'https://teviq-in-git-staging-teviq-ai.vercel.app';
const issuerId = 'teviq-website-qa-issuer';
const signatureDomain = 'teviq-website-qa-relay-v1\n';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const proofAgeMs = 90_000;
const maxMessageBytes = 800;
const maxInferenceTokens = 5_000;
const fields = ['brandId', 'conversationId', 'installationId', 'issuedAt', 'issuerId', 'keyId',
  'message', 'origin', 'requestId', 'revision', 'version'];

function configuration(env = process.env) {
  if (env.NODE_ENV !== 'staging' || env.SUPABASE_URL !== databaseOrigin ||
      !isBillingTestDatabaseConfigured(env) || env.BILLING_TEST_ENABLED !== 'false' ||
      env.QA_WEBSITE_RELAY_STAGING_ENABLED !== 'true' || !env.SUPABASE_SERVICE_ROLE_KEY || !env.GROQ_API_KEY ||
      Buffer.byteLength(env.WIDGET_SESSION_SECRET ?? '') < 32 ||
      env.QA_WEBSITE_RELAY_SECRET === env.WIDGET_SESSION_SECRET ||
      !/^teviq-billing-qa-[a-z0-9]{12}$/.test(env.QA_WEBSITE_RELAY_BRAND ?? '') ||
      !uuid.test(env.QA_WEBSITE_RELAY_INSTALLATION_ID ?? '') ||
      !/^[1-9][0-9]{0,8}$/.test(env.QA_WEBSITE_RELAY_REVISION ?? '') ||
      !/^[A-Za-z0-9._-]{1,60}$/.test(env.QA_WEBSITE_RELAY_KEY_ID ?? '') ||
      !/^[a-f0-9]{64}$/.test(env.QA_WEBSITE_RELAY_SECRET ?? '') ||
      env.AI_TRIAL_METERING_ENABLED !== 'true' || env.AI_WALLET_FOUNDATION_ENABLED !== 'true' ||
      env.AI_FUNDED_USAGE_ENABLED !== 'true' || (env.GROQ_MODEL ?? 'openai/gpt-oss-20b') !== 'openai/gpt-oss-20b') return null;
  return { issuerId, origin: websiteOrigin, brandId: env.QA_WEBSITE_RELAY_BRAND,
    installationId: env.QA_WEBSITE_RELAY_INSTALLATION_ID, revision: Number(env.QA_WEBSITE_RELAY_REVISION),
    keyId: env.QA_WEBSITE_RELAY_KEY_ID, secret: env.QA_WEBSITE_RELAY_SECRET, dbKey: env.SUPABASE_SERVICE_ROLE_KEY };
}

function authenticateRelay({ raw, body, signature, config, now = Date.now() }) {
  if (!config || !Buffer.isBuffer(raw) || !raw.length || raw.length > 4096 ||
      typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return null;
  const calculated = createHmac('sha256', Buffer.from(config.secret, 'hex')).update(signatureDomain).update(raw).digest();
  if (!timingSafeEqual(calculated, Buffer.from(signature, 'hex'))) return null;
  const keys = Object.keys(body ?? {}).sort();
  if (keys.length !== fields.length || keys.some((key, index) => key !== fields[index]) ||
      body.version !== 1 || body.keyId !== config.keyId || body.issuerId !== config.issuerId ||
      body.brandId !== config.brandId || body.installationId !== config.installationId ||
      body.revision !== config.revision || body.origin !== config.origin ||
      !uuid.test(body.requestId ?? '') || !uuid.test(body.conversationId ?? '') ||
      !Number.isSafeInteger(body.issuedAt) || body.issuedAt > now || body.issuedAt <= now - proofAgeMs ||
      typeof body.message !== 'string' || !body.message || body.message !== body.message.trim() ||
      Buffer.byteLength(body.message, 'utf8') > maxMessageBytes) return null;
  return { ...body, proofDigest: createHmac('sha256', Buffer.from(config.secret, 'hex'))
    .update('teviq-website-qa-proof-v1\n').update(raw).digest('hex') };
}

function websiteQaRpc(config) {
  return async (name, body) => {
    const response = await fetch(`${databaseOrigin}/rest/v1/rpc/${name}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { apikey: config.dbKey, Authorization: `Bearer ${config.dbKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error('Website QA database request unavailable');
    return response.json();
  };
}

const bytea = value => '\\x' + value;

function createSiteOperation(proof, rpc) {
  const scope = { brandId: proof.brandId, installationId: proof.installationId, revision: proof.revision, origin: proof.origin };
  const token = createRegionalWebsiteRelaySession(scope, proof);
  const session = verifyRegionalWebsiteSession(token, scope);
  if (!session) throw new Error('Invalid Website QA session');
  const base = { p_brand: proof.brandId, p_session: bytea(session.fingerprint) };
  return {
    brandId: proof.brandId,
    customerId: session.customerId,
    requestId: proof.requestId,
    bind: () => rpc('claim_isolated_website_qa_operation', {
      ...base, p_issuer: proof.issuerId, p_installation: proof.installationId, p_revision: proof.revision,
      p_origin: proof.origin, p_event: proof.requestId, p_issuer_expires: new Date(proof.issuedAt + proofAgeMs).toISOString(),
      p_customer: session.customerId, p_expires: session.expiresAt, p_fingerprint: fingerprintWidgetRequest(proof.message, null),
      p_proof: bytea(proof.proofDigest)
    }),
    call: (method, operationId, extra = {}) => rpc(method, { ...base, p_operation: operationId, ...extra })
  };
}

function denied() {
  return Object.assign(new Error('Regional Website AI usage is unavailable'), { code: 'ai_trial_limit' });
}

async function runWebsiteQaGroq({ operation, lane, model, reservedTokens, globalDailyMax, completionLimit, isIncompleteReply }, request) {
  if (!lane || !uuid.test(operation.id ?? '') || !Number.isSafeInteger(reservedTokens) ||
      reservedTokens <= 0 || reservedTokens > maxInferenceTokens || completionLimit !== 1024 ||
      !Number.isSafeInteger(globalDailyMax) || globalDailyMax <= 0 || globalDailyMax > 100000 ||
      model !== 'openai/gpt-oss-20b') throw denied();
  try {
    const dispatch = await lane.call('begin_isolated_website_qa_call', operation.id, {
      p_model: model, p_reserved: reservedTokens, p_global_max: globalDailyMax
    });
    const deadline = Date.parse(dispatch?.dispatchBefore);
    if (dispatch?.status !== 'claimed' || dispatch.reservationId !== operation.id ||
        !uuid.test(dispatch.dispatchId ?? '') || !Number.isFinite(deadline) || Date.now() >= deadline) throw denied();
    const { data, receipt } = await request(completionLimit, deadline);
    const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = data?.usage ?? {};
    if (![prompt, completion, total].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647) ||
        total !== prompt + completion || receipt?.httpStatus !== 200 ||
        !/^(?:req|rq)_[A-Za-z0-9_-]{6,100}$/.test(receipt.requestId ?? '') ||
        !/^chatcmpl-[A-Za-z0-9_-]{6,100}$/.test(receipt.completionId ?? '') || receipt.responseModel !== model) throw denied();
    const cached = data.usage.prompt_tokens_details?.cached_tokens;
    const { message, finish_reason: finishReason } = data.choices?.[0] ?? {};
    const reply = typeof message?.content === 'string' && !isIncompleteReply(message.content, finishReason)
      ? message.content.trim() : null;
    const exactEvidence = { p_dispatch: dispatch.dispatchId, p_request: receipt.requestId, p_completion_id: receipt.completionId,
      p_http_status: receipt.httpStatus, p_prompt: prompt, p_completion: completion, p_total: total,
      p_model: receipt.responseModel, p_cached: Number.isInteger(cached) && cached >= 0 && cached <= prompt ? cached : null, p_reply: reply };
    const finalize = () => lane.call('finish_isolated_website_qa_call', operation.id, exactEvidence);
    let evidence;
    try { evidence = await finalize(); } catch { evidence = await finalize(); }
    if (!reply || !['recorded', 'already_recorded'].includes(evidence?.receiptState) ||
        !['bound', 'already_bound'].includes(evidence.replyState) ||
        !['settled', 'already_settled'].includes(evidence.settlementState)) throw denied();
    lane.proof = { reply, dispatchId: dispatch.dispatchId };
    return reply;
  } catch {
    // Never retry inference. An ambiguous response remains held in the exact reservation.
    throw denied();
  }
}

module.exports = { websiteOrigin, issuerId, configuration, authenticateRelay, websiteQaRpc, createSiteOperation, runWebsiteQaGroq };
