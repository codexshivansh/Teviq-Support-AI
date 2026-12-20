const upgrade = require('./paidUpgradeMandate.service');

const PREDECESSOR = 'paid_upgrade_predecessor';
const CLOSED_CANDIDATE = 'paid_upgrade_closed_candidate';
const PENDING_CANDIDATE = 'paid_upgrade_pending_candidate';
const MAX_TEST_AUTHORIZATION_PAISE = 500;

function evidenceError(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

async function listMandates({ db, result, subscriptionId = null, providerId = null, transfer = false }) {
  if (!transfer && !upgrade.providerEvidenceEnabled()) return [];
  const mandates = await result(db.rpc('list_paid_upgrade_mandates', {
    p_subscription: subscriptionId, p_provider: providerId
  }));
  if (!Array.isArray(mandates) || mandates.length >= 21 ||
      mandates.some(row => subscriptionId ? row.subscription_id !== subscriptionId : row.provider_id !== providerId)) {
    throw evidenceError('Paid upgrade mandate history is inconsistent or exceeds the review limit.');
  }
  return mandates;
}

function verifyIdentity(remote, mandate) {
  if (remote?.id !== mandate.provider_id || remote.plan_id !== mandate.plan_id || remote.quantity !== 1 ||
      remote.start_at * 1000 !== Date.parse(mandate.start_at)) {
    throw evidenceError('Provider mandate did not match the paid upgrade history.');
  }
  if (mandate.kind !== PREDECESSOR &&
      (remote.created_at * 1000 !== Date.parse(mandate.created_at) ||
       remote.expire_by * 1000 !== Date.parse(mandate.expires_at) ||
       remote.notes?.teviq_upgrade_quote_id !== mandate.quote_id ||
       remote.notes?.teviq_subscription_id !== mandate.subscription_id)) {
    throw evidenceError('Provider candidate did not match its recorded upgrade.');
  }
}

// A provider period/count can change if an unexpected charge is posted. Compare
// those fields after binding identity so the operator can see the late debit.
function hasLifecycleDifference(remote, mandate) {
  if (mandate.kind === PREDECESSOR) {
    return remote.status !== 'cancelled' || remote.charge_at !== null ||
      remote.ended_at * 1000 !== Date.parse(mandate.ended_at) ||
      remote.current_start * 1000 !== Date.parse(mandate.period_start) ||
      remote.current_end * 1000 !== Date.parse(mandate.period_end) ||
      !Number.isSafeInteger(remote.paid_count) || remote.paid_count < 1;
  }
  return mandate.kind === CLOSED_CANDIDATE &&
    (!['cancelled', 'expired'].includes(remote.status) || remote.charge_at !== null ||
      remote.current_start !== null || remote.current_end !== null || remote.paid_count !== 0);
}

function reviewState({ remote, mandate, financial, ledger }) {
  const source = mandate.kind === PREDECESSOR
    ? ledger.find(row => row.payment_id === mandate.source_payment_id)
    : null;
  const sourceMismatch = mandate.kind === PREDECESSOR &&
    (!source || source.amount_paise !== mandate.amount_paise ||
      Date.parse(source.period_start) !== Date.parse(mandate.period_start) ||
      Date.parse(source.period_end) !== Date.parse(mandate.period_end));
  const authorizationInvoices = financial.paidInvoices.filter(invoice => invoice.ledgerStatus === 'outside_recurring_ledger');
  const invalidAuthorizations = authorizationInvoices.some(invoice =>
    invoice.amountPaise > MAX_TEST_AUTHORIZATION_PAISE) ||
    (mandate.kind === CLOSED_CANDIDATE && authorizationInvoices.length > 1);
  return {
    charge: hasLifecycleDifference(remote, mandate) || sourceMismatch || invalidAuthorizations ||
      financial.missingProviderInvoiceIds.length > 0 || financial.nonPaidLedgerInvoiceIds.length > 0 ||
      financial.unresolvedInvoiceIds.length > 0 ||
      (mandate.kind === CLOSED_CANDIDATE && ledger.length > 0) ||
      financial.paidInvoices.some(invoice => ['not_recorded', 'mismatch'].includes(invoice.ledgerStatus)),
    refund: financial.paidInvoices.some(invoice => invoice.ledgerStatus === 'matches' && invoice.refundedPaise > 0)
  };
}

module.exports = {
  listMandates, verifyIdentity, reviewState, PREDECESSOR, CLOSED_CANDIDATE, PENDING_CANDIDATE, evidenceError
};
