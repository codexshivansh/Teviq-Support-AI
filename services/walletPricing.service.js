// Versioned INR pricing for the currently approved billing catalog.
// One rupee = 100 paise; one paise = 10,000 ledger subpaise.
// The USD/currency-aware catalog will be added separately; do not reuse this
// rate for another currency or accept a silent unit/price change from env.
const SUBPAISE_PER_PAISE = 10_000;
const INR_PREPAID_PRICE_PAISE_PER_MILLION = 19_900;
const INR_PREPAID_RATE_SUBPAISE_PER_MILLION =
  INR_PREPAID_PRICE_PAISE_PER_MILLION * SUBPAISE_PER_PAISE;

function configuredIndianWalletRate(env = process.env) {
  const raw = env.AI_WALLET_RATE_SUBPAISE_PER_MILLION;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return null;
  const amount = Number(raw);
  return amount === INR_PREPAID_RATE_SUBPAISE_PER_MILLION ? amount : null;
}

function configuredWalletRechargeTaxBps(env = process.env) {
  const raw = env.WALLET_RECHARGE_TAX_BPS;
  return typeof raw === 'string' && /^(?:\d{1,4}|10000)$/.test(raw) ? Number(raw) : null;
}

module.exports = { SUBPAISE_PER_PAISE, INR_PREPAID_PRICE_PAISE_PER_MILLION,
  INR_PREPAID_RATE_SUBPAISE_PER_MILLION, configuredIndianWalletRate, configuredWalletRechargeTaxBps };
