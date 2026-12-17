const { createClient } = require('@supabase/supabase-js');

const MIN_AGE_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;
const RECOVERY_BATCH_SIZE = 10;

async function listStaleReservations(db, now = Date.now()) {
  const cutoff = new Date(now - MIN_AGE_MS).toISOString();
  const fields = 'id,brand_id,status,channel,created_at';
  const stagingReceipts = process.env.NODE_ENV === 'staging' &&
    process.env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const { data, error } = await db.from('ai_wallet_reservations')
    .select(stagingReceipts ? `${fields},groq_receipt:ai_groq_request_receipts(provider_request_id,completion_id,http_status,total_tokens,next_settlement_attempt_at,settlement_recovery_attempts)` : fields)
    .in('status', ['reserved', 'unknown'])
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(PAGE_SIZE + 1);
  if (error) throw error;
  const rows = data || [];
  return { reservations: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE };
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

module.exports = { listStaleReservations, recoverFundedGroqReceipts, startAiUsageReconciliationMonitor };
