const { createClient } = require('@supabase/supabase-js');

const MIN_AGE_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;
const PLATFORM_PAGE_SIZE = 20;
const RECOVERY_BATCH_SIZE = 10;

const cursorTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const cursorId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function parseStaleReservationCursor(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,150}$/.test(value)) return null;
  const pairs = Buffer.from(value, 'base64url').toString('utf8').split('|');
  const [createdAt, id] = pairs;
  if (pairs.length !== 2 || !cursorTimestamp.test(createdAt) || !Number.isFinite(Date.parse(createdAt)) ||
      !cursorId.test(id)) return null;
  return { createdAt, id };
}

async function listStaleReservations(db, now = Date.now(), after = null) {
  const cutoff = new Date(now - MIN_AGE_MS).toISOString();
  const fields = 'id,brand_id,status,channel,created_at';
  const stagingReceipts = process.env.NODE_ENV === 'staging' &&
    process.env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  let query = db.from('ai_wallet_reservations')
    .select(stagingReceipts ? `${fields},groq_receipt:ai_groq_request_receipts(provider_request_id,completion_id,http_status,total_tokens,next_settlement_attempt_at,settlement_recovery_attempts)` : fields)
    .in('status', ['reserved', 'unknown'])
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });
  if (after) {
    const { createdAt, id } = after;
    query = query.or(`created_at.gt.${createdAt},and(created_at.eq.${createdAt},id.gt.${id})`);
  }
  const { data, error } = await query.limit(PAGE_SIZE + 1);
  if (error) throw error;
  const rows = data || [];
  const reservations = rows.slice(0, PAGE_SIZE);
  const more = rows.length > PAGE_SIZE;
  const last = reservations.at(-1);
  const next = more ? Buffer.from(`${last.created_at}|${last.id}`).toString('base64url') : null;
  return { reservations, more, next };
}

async function readPlatformFundedUsageReview(db, actor, brandId, after) {
  const { data, error } = await db.rpc("read_platform_funded_usage_review", {
    p_actor: actor,
    p_brand_id: brandId,
    p_after_at: after?.createdAt ?? null,
    p_after_id: after?.id ?? null
  });
  if (error) throw error;
  if (data === null) return null;
  if (!Array.isArray(data) || data.length > PLATFORM_PAGE_SIZE + 1) throw new Error("Invalid funded usage review page.");
  const reservations = data.slice(0, PLATFORM_PAGE_SIZE).map(row => {
    const { id, createdAt, channel, status, maximumTokens, includedTokensHeld, prepaidSubpaiseHeld, receipt } = row;
    if (typeof id !== "string" || !cursorId.test(id) || typeof createdAt !== "string" ||
        !cursorTimestamp.test(createdAt) || !Number.isFinite(Date.parse(createdAt)) ||
        !["widget", "whatsapp", "instagram"].includes(channel) || !["reserved", "unknown"].includes(status) ||
        !Number.isSafeInteger(maximumTokens) || maximumTokens < 1 ||
        !Number.isSafeInteger(includedTokensHeld) || includedTokensHeld < 0 ||
        typeof prepaidSubpaiseHeld !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(prepaidSubpaiseHeld)) {
      throw new Error("Invalid funded usage review row.");
    }
    let evidence = null;
    if (receipt !== null) {
      const { requestId, completionId, httpStatus, recordedTokens } = receipt;
      if ((requestId !== null && (typeof requestId !== "string" || !/^(req|rq)_[A-Za-z0-9_-]{6,100}$/.test(requestId))) ||
          (completionId !== null && (typeof completionId !== "string" || !/^chatcmpl-[A-Za-z0-9_-]{6,100}$/.test(completionId))) ||
          !Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus > 599 ||
          (recordedTokens !== null && (!Number.isSafeInteger(recordedTokens) || recordedTokens < 0))) {
        throw new Error("Invalid funded usage receipt.");
      }
      evidence = { requestId, completionId, httpStatus, recordedTokens };
    }
    return { id, createdAt, channel, status, maximumTokens, includedTokensHeld, prepaidSubpaiseHeld, receipt: evidence };
  });
  const last = reservations.at(-1);
  const next = data.length > PLATFORM_PAGE_SIZE
    ? Buffer.from(`${last.createdAt}|${last.id}`).toString("base64url") : null;
  return { reservations, next };
}

async function recoverFundedGroqReceipts({ env = process.env, db } = {}) {
  if (env.NODE_ENV !== 'staging' || env.SUPABASE_URL !== 'https://eqhuiejxacgjmgrbubgw.supabase.co' ||
      env.AI_FUNDED_USAGE_ENABLED !== 'true' || env.AI_WALLET_FOUNDATION_ENABLED !== 'true' ||
      env.AI_TRIAL_METERING_ENABLED !== 'true') return null;
  db ??= createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const summary = { recovered: 0, pending: 0, errors: 0 };
  // One RPC is one transaction, so a worker never holds locks on two wallets.
  for (let index = 0; index < RECOVERY_BATCH_SIZE; index++) {
    const { data, error } = await db.rpc('recover_funded_groq_receipts');
    if (error) throw error;
    if (!['checked', 'recovered', 'pending', 'errors'].every(key =>
      Number.isSafeInteger(data?.[key]) && data[key] >= 0)) {
      throw new Error('Invalid funded Groq recovery result');
    }
    summary.recovered += data.recovered;
    summary.pending = data.pending;
    summary.errors += data.errors;
    if (!data.checked || !data.pending) break;
  }
  return summary;
}

function startAiUsageReconciliationMonitor({ db, intervalMs = 5 * 60 * 1000 } = {}) {
  if (process.env.NODE_ENV === 'production' ||
      process.env.AI_FUNDED_USAGE_ENABLED !== 'true' ||
      process.env.AI_WALLET_FOUNDATION_ENABLED !== 'true') return () => {};
  const client = db || createClient(process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY);
  let running = false;
  async function scan() {
    if (running) return;
    running = true;
    try {
      const { reservations, more } = await listStaleReservations(client);
      if (reservations.length) {
        // No automatic release: an interrupted provider call may have consumed
        // billable tokens. Persisted rows stay held for evidence-based review.
        console.error('[ai-usage] Stale reservations require reconciliation', {
          count: reservations.length, more,
          oldestReservationId: reservations[0].id,
          oldestCreatedAt: reservations[0].created_at
        });
      }
    } catch (error) {
      console.error('[ai-usage] Reconciliation scan failed', { message: error.message });
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void scan(), intervalMs);
  timer.unref?.();
  void scan();
  return () => clearInterval(timer);
}

module.exports = { listStaleReservations, parseStaleReservationCursor, readPlatformFundedUsageReview,
  recoverFundedGroqReceipts, startAiUsageReconciliationMonitor };
