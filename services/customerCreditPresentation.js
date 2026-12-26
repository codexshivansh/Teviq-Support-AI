function formatCustomerCredits(units) {
  if (typeof units === 'number' && !Number.isSafeInteger(units)) throw new Error('invalid_credit_units');
  if (!/^(0|[1-9][0-9]*)$/.test(String(units))) throw new Error('invalid_credit_units');
  const value = BigInt(units);
  const fraction = (value % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  const whole = (value / 1000n).toString();
  return fraction ? `${whole}.${fraction}` : whole;
}

function customerAiUsage({ day, creditsConsumed, trial, trialExpiresAt }) {
  const creditAmount = /^(0|[1-9][0-9]*)(\.[0-9]{1,3})?$/;
  if (typeof creditsConsumed !== 'string' || !creditAmount.test(creditsConsumed)) throw new Error('invalid_customer_credits');
  return {
    day,
    meteringEnabled: true,
    creditsConsumed,
    trialExpiresAt: trialExpiresAt ?? (trial?.enabled && trial.access_mode === 'trial' ? trial.ends_at ?? null : null)
  };
}

function customerWalletAnalytics(data) {
  const { from, to, totalTokens, funding, channels, daily } = data;
  return {
    from,
    to,
    consumedCredits: formatCustomerCredits(totalTokens),
    funding: {
      includedCredits: formatCustomerCredits(funding.includedTokens),
      prepaidCredits: formatCustomerCredits(funding.prepaidTokens),
      unclassifiedCredits: formatCustomerCredits(funding.unclassifiedTokens),
      creditSpentSubpaise: funding.creditSpentSubpaise
    },
    channels: {
      widget: formatCustomerCredits(channels.widget),
      whatsapp: formatCustomerCredits(channels.whatsapp),
      instagram: formatCustomerCredits(channels.instagram),
      unattributed: formatCustomerCredits(channels.unattributed)
    },
    daily: daily.map(({ day, tokens }) => ({ day, credits: formatCustomerCredits(tokens) }))
  };
}

module.exports = { customerAiUsage, customerWalletAnalytics, formatCustomerCredits };
