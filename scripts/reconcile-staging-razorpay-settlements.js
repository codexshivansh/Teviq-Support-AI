const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { parse } = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { settlementReportDay } = require('../services/razorpaySettlementEvidence.service');

const isolatedOrigin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const usage = 'Usage: node scripts/reconcile-staging-razorpay-settlements.js YYYY-MM-DD [--record | --regional-quote UUID]';

async function main() {
  const [day, recordArgument, quoteId, ...extra] = process.argv.slice(2);
  if (day === '--help' && recordArgument === undefined) {
    console.log(usage);
    return;
  }
  const ordinaryReport = (recordArgument === undefined || recordArgument === '--record') && quoteId === undefined;
  const regionalQuote = recordArgument === '--regional-quote' &&
    typeof quoteId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(quoteId);
  if (!day || extra.length || (!ordinaryReport && !regionalQuote)) throw new Error(usage);
  const recorded = recordArgument === '--record';
  const reportDay = settlementReportDay(day);
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  if (!isBillingTestDatabaseConfigured(env) || env.SUPABASE_URL !== isolatedOrigin ||
      !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Expected the isolated staging Supabase project.');
  }

  const gateway = createSubscriptionGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  const keyFingerprint = createHash('sha256').update(gateway.keyId).digest('hex');
  const db = createClient(isolatedOrigin, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  if (regionalQuote) {
    const brand = env.REGIONAL_PREPAID_QUOTE_TEST_BRAND;
    if (!brand || brand === 'teviq') throw new Error('Expected the isolated regional recharge workspace.');
    const { data, error } = await db.rpc('read_regional_prepaid_settlement_evidence', {
      p_brand: brand, p_quote: quoteId, p_report_day: reportDay, p_source_key_fingerprint: keyFingerprint
    }).abortSignal(AbortSignal.timeout(30000));
    if (error) throw new Error('Isolated regional settlement evidence could not be read.');
    const state = data?.state ?? 'unavailable';
    if (!['matched', 'review', 'pending', 'report_unavailable', 'unallocated', 'unposted', 'unavailable'].includes(state)) {
      throw new Error('Unexpected regional settlement response.');
    }
    console.log(JSON.stringify(data ?? { state }, null, 2));
    if (state !== 'matched') process.exitCode = 2;
    return;
  }

  const entries = await gateway.settlementReport(reportDay);
  const { data, error } = await db.rpc('reconcile_razorpay_test_settlement_report', {
    p_source_key_fingerprint: keyFingerprint, p_day: reportDay, p_entries: entries, p_record: recorded
  }).abortSignal(AbortSignal.timeout(30000));
  if (error) throw new Error('Isolated settlement reconciliation failed.', { cause: error });
  if (data?.mode !== 'test' || data.reportDay !== reportDay || data.rows !== entries.length ||
      typeof data.reportNeedsReview !== 'boolean' || !Array.isArray(data.currencies) ||
      (recorded ? !Number.isSafeInteger(data.recordedRevision) || data.recordedRevision < 1 :
        data.recordedRevision !== null)) {
    throw new Error('Unexpected settlement report response.');
  }

  const moneyFields = ['creditMinor', 'debitMinor', 'feeMinor', 'taxMinor'];
  const stateFields = ['matched', 'unallocated', 'pending', 'needsReview'];
  let counted = 0;
  const currencies = new Set();
  const isMinorAmount = amount => typeof amount === 'string' && /^(?:0|[1-9][0-9]*)$/.test(amount);
  for (const group of data.currencies) {
    if (!group || typeof group.currency !== 'string' || !/^[A-Z]{3}$/.test(group.currency) ||
        currencies.has(group.currency) ||
        !stateFields.every(field => Number.isSafeInteger(group[field]) && group[field] >= 0 && group[field] <= data.rows) ||
        !moneyFields.every(field => data.reportNeedsReview ? group[field] === null : isMinorAmount(group[field])) ||
        !['unallocatedCreditMinor', 'unallocatedDebitMinor'].every(field => isMinorAmount(group[field]))) {
      throw new Error('Unexpected settlement report totals.');
    }
    currencies.add(group.currency);
    counted += stateFields.reduce((sum, field) => sum + group[field], 0);
  }
  if (counted !== data.rows) throw new Error('Incomplete settlement report totals.');

  console.log(JSON.stringify(data, null, 2));
  if (data.reportNeedsReview || data.currencies.some(group => group.needsReview > 0)) process.exitCode = 2;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
