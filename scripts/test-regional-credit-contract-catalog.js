const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { getRegionalCreditOffer } = require('../services/creditBillingCatalog.service');

const catalogQuery = `
  select market, commercial_version as "commercialVersion", currency, amount_minor as "amountMinor",
    monthly_credits as "monthlyCredits", channels, billing_interval as interval, interval_count as "intervalCount"
  from teviq_billing_private.regional_credit_contract_terms
  where retired_at is null
  order by market
`;

function assertRegionalContractCatalogParity(rows) {
  const expected = ['india', 'international'].map(market => {
    const { version, currency, amountMinor, monthlyCredits, channels, interval } = getRegionalCreditOffer(market).subscription;
    return { market, commercialVersion: version, currency, amountMinor, monthlyCredits, channels, interval, intervalCount: 1 };
  });
  assert.deepEqual(rows, expected);
}

if (require.main === module) {
  if (process.argv[2] === '--query') console.log(`select jsonb_agg(row order by row.market) from (${catalogQuery}) row`);
  else {
    assertRegionalContractCatalogParity(JSON.parse(readFileSync(0, 'utf8')));
    console.log('PASS stored regional contract versions and terms match the shared catalog');
  }
}

module.exports = { catalogQuery, assertRegionalContractCatalogParity };
