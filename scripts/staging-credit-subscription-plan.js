const { createHash } = require('node:crypto');
const { mkdir, open, readFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { parse } = require('dotenv');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { creditSubscriptionPlan, creditTestProviderPlanName,
  verifyRegionalCreditProviderPlan } = require('../services/creditBillingCatalog.service');

const stageDatabase = 'https://eqhuiejxacgjmgrbubgw.supabase.co';

function validatePlan(plan) {
  if (!/^plan_[A-Za-z0-9]+$/.test(plan?.id || '') || plan.entity !== 'plan' ||
      plan.period !== 'monthly' || plan.interval !== 1 || plan.item?.name !== creditTestProviderPlanName ||
      plan.item?.amount !== creditSubscriptionPlan.amount_paise || plan.item?.currency !== creditSubscriptionPlan.currency) {
    throw new Error('credit_plan_terms_mismatch');
  }
  return plan;
}

async function findPlan(gateway) {
  let match = null;
  const seen = new Set();
  for (let skip = 0; skip < 1000; skip += 100) {
    const page = await gateway.listPlans(skip);
    if (page?.entity !== 'collection' || !Array.isArray(page.items) || page.items.length > 100) {
      throw new Error('plan_inventory_incomplete');
    }
    for (const plan of page.items) {
      if (!/^plan_[A-Za-z0-9]+$/.test(plan?.id || '') || seen.has(plan.id)) {
        throw new Error('plan_inventory_incomplete');
      }
      seen.add(plan.id);
      if (plan.item?.name !== creditTestProviderPlanName) continue;
      if (match) throw new Error('multiple_credit_plans_require_review');
      match = validatePlan(plan);
    }
    if (page.items.length < 100) return match;
  }
  throw new Error('plan_inventory_incomplete');
}

async function run() {
  const args = process.argv.slice(2);
  const regional = args.length === 2 && args[0] === '--verify-market' && ['india', 'international'].includes(args[1]);
  if (!regional && (args.length > 1 || (args.length === 1 && args[0] !== '--create'))) {
    throw new Error('expected_optional_create_or_verify_market');
  }
  const env = parse(await readFile(join(__dirname, '../.env.staging')));
  if (env.NODE_ENV !== 'staging' || !isBillingTestDatabaseConfigured(env) ||
      new URL(env.SUPABASE_URL).origin !== stageDatabase || !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '')) {
    throw new Error('isolated_staging_test_mode_required');
  }
  const gateway = createSubscriptionGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  if (regional) {
    let mappings;
    try {
      mappings = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS || '{}');
    } catch {
      throw new Error('credit_plan_not_configured');
    }
    console.log(JSON.stringify(await verifyRegionalCreditProviderPlan(gateway, mappings, args[1])));
    return;
  }
  let match = await findPlan(gateway);
  if (!match && args[0] === '--create') {
    const journalDirectory = join(homedir(), '.codex', 'teviq-private-approvals');
    const account = createHash('sha256').update(gateway.keyId).digest('hex');
    await mkdir(journalDirectory, { recursive: true, mode: 0o700 });
    // A second process or ambiguous POST can reuse read-only inventory.
    // The journal deliberately never permits a second POST for this credential.
    const journal = await open(join(journalDirectory, `credit-plan-${account}.json`), 'wx', 0o600)
      .catch(error => { if (error.code === 'EEXIST') throw new Error('credit_plan_creation_needs_read_only_review'); throw error; });
    try {
      await journal.writeFile(JSON.stringify({ version: creditSubscriptionPlan.id, startedAt: new Date().toISOString() }));
      await journal.sync();
      match = await findPlan(gateway);
      if (!match) {
        const created = validatePlan(await gateway.createMonthlyPlan({
          name: creditTestProviderPlanName, amount: creditSubscriptionPlan.amount_paise, currency: creditSubscriptionPlan.currency
        }));
        match = validatePlan(await gateway.plan(created.id));
        if (match.id !== created.id) throw new Error('credit_plan_readback_mismatch');
      }
      await journal.writeFile(`\n${JSON.stringify({ planId: match.id, verifiedAt: new Date().toISOString() })}\n`);
      await journal.sync();
    } finally {
      await journal.close();
    }
  }
  if (!match) return console.log('No dedicated credit subscription plan found in Razorpay Test Mode.');
  const verified = validatePlan(await gateway.plan(match.id));
  if (verified.id !== match.id) throw new Error('credit_plan_readback_mismatch');
  console.log(JSON.stringify({ version: creditSubscriptionPlan.id, providerPlanId: verified.id,
    amountMinor: verified.item.amount, currency: verified.item.currency, period: verified.period, interval: verified.interval }));
}

run().catch(error => {
  console.error(`Credit subscription test plan: ${error.httpStatus ? `provider HTTP ${error.httpStatus}` : error.code || error.message}`);
  process.exitCode = 1;
});
