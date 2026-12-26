// Test fixtures only. Commercial caps/taxes require approval before live checkout.
const plans = [
  { id: 'starter-test-v1', name: 'Starter', amount_paise: 99900, included_tokens_per_paid_cycle: 1_000_000, features: ['widget'] },
  { id: 'standard-test-v1', name: 'Standard', amount_paise: 249900, included_tokens_per_paid_cycle: 3_000_000, features: ['widget', 'whatsapp'] },
  { id: 'growth-test-v1', name: 'Growth', amount_paise: 319900, included_tokens_per_paid_cycle: 6_000_000, features: ['widget', 'whatsapp', 'instagram'] }
].map(plan => Object.freeze({ ...plan, currency: 'INR', duration_days: 30, max_calls_per_day: 30, max_tokens_per_day: 30000 }));
const customerPlans = plans.map(({ id, name, amount_paise, included_tokens_per_paid_cycle, features, currency, duration_days }) => ({
  id, name, amount_paise, currency, duration_days, features,
  includedCredits: included_tokens_per_paid_cycle / 1000
}));
module.exports = { plans, customerPlans };
