const dayMs = 24 * 60 * 60 * 1000;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const currencyCode = /^[A-Z]{3}$/;
const transferReference = /^[A-Za-z0-9]{6,64}$/;
const sha256 = /^[a-f0-9]{64}$/;
const amountMinor = /^[1-9][0-9]{0,17}$/;
const reportLimit = 100_000;

function assertEvidence(condition, code) {
  if (!condition) throw new Error(code);
}

function keys(row, fields, code) {
  assertEvidence(row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === fields.length && fields.every(field => Object.hasOwn(row, field)), code);
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

function toDay(value) {
  assertEvidence(matches(/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/, value), 'invalid_evidence_date');
  const time = Date.parse(value + 'T00:00:00Z');
  assertEvidence(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value, 'invalid_evidence_date');
  return time / dayMs;
}

function archiveSource(source, { byReference, byDigest }, kind, scope) {
  const { documentRef, documentSha256 } = source;
  assertEvidence(matches(identifier, documentRef) && matches(sha256, documentSha256), 'invalid_archive_reference');
  const prior = byReference.get(documentRef);
  assertEvidence(!prior || (prior.documentSha256 === documentSha256 && prior.kind === kind && prior.scope === scope),
    'archive_reference_changed');
  const reference = byDigest.get(documentSha256);
  assertEvidence(!reference || reference === documentRef, 'duplicate_archive_document');
  byReference.set(documentRef, { documentRef, documentSha256, kind, scope });
  byDigest.set(documentSha256, documentRef);
  return documentRef;
}

function assertSize(size) {
  assertEvidence(size <= reportLimit, 'evidence_limit_exceeded');
}

function normalizeCredit(row, from, through, bankRef, documentRef) {
  keys(row, ['entryRef', 'utr', 'direction', 'currency', 'amountMinor', 'postedOn'], 'invalid_bank_entry');
  assertEvidence(matches(identifier, row.entryRef) && (row.utr === null || matches(transferReference, row.utr)) &&
    matches(currencyCode, row.currency) && matches(amountMinor, row.amountMinor) &&
    ['credit', 'debit'].includes(row.direction), 'invalid_bank_entry');
  const posted = toDay(row.postedOn);
  assertEvidence(posted >= from && posted <= through, 'bank_entry_outside_statement');
  return { ...row, bankRef, posted, documentRef };
}

function readStatements(statements, cutoff, documents) {
  const unique = new Map();
  const coverage = new Map();
  const statementSources = new Set();
  let seen = 0;
  for (const statement of statements) {
    keys(statement, ['bankRef', 'from', 'through', 'documentRef', 'documentSha256', 'entries'], 'invalid_bank_statement');
    assertEvidence(matches(identifier, statement.bankRef) && Array.isArray(statement.entries), 'invalid_bank_statement');
    const from = toDay(statement.from);
    const through = toDay(statement.through);
    assertEvidence(from <= through && through <= cutoff, 'invalid_statement_period');
    const documentRef = archiveSource(statement, documents, 'bank_statement', statement.bankRef);
    assertEvidence(!statementSources.has(documentRef), 'duplicate_statement_source');
    statementSources.add(documentRef);
    if (!coverage.has(statement.bankRef)) coverage.set(statement.bankRef, []);
    coverage.get(statement.bankRef).push([from, through]);
    seen += statement.entries.length;
    assertSize(seen);
    for (const row of statement.entries) {
      const entry = normalizeCredit(row, from, through, statement.bankRef, documentRef);
      const identity = entry.bankRef + ':' + entry.entryRef;
      const prior = unique.get(identity);
      if (prior) {
        assertEvidence(['utr', 'direction', 'currency', 'amountMinor', 'postedOn'].every(field => prior[field] === entry[field]),
          'conflicting_bank_entry');
        prior.documents.add(documentRef);
      } else {
        unique.set(identity, { ...entry, documents: new Set([documentRef]) });
      }
    }
  }
  for (const [bankRef, periods] of coverage) {
    const contiguous = [];
    for (const [from, through] of periods.sort((first, second) => first[0] - second[0])) {
      const tail = contiguous.at(-1);
      if (tail && from <= tail[1] + 1) tail[1] = Math.max(tail[1], through);
      else contiguous.push([from, through]);
    }
    coverage.set(bankRef, contiguous);
  }
  return { entries: [...unique.values()], coverage };
}

function readTransfers(transfers, cutoff, documents) {
  const unique = new Map();
  for (const row of transfers) {
    keys(row, ['merchantRef', 'settlementId', 'bankRef', 'utr', 'currency', 'netMinor', 'status',
      'createdOn', 'processedOn', 'documentRef', 'documentSha256'], 'invalid_provider_transfer');
    assertEvidence(matches(identifier, row.merchantRef) && matches(identifier, row.bankRef) &&
      matches(/^setl_[A-Za-z0-9]{1,100}$/, row.settlementId) && (row.utr === null || matches(transferReference, row.utr)) &&
      matches(currencyCode, row.currency) && matches(amountMinor, row.netMinor) &&
      ['created', 'processed', 'failed'].includes(row.status), 'invalid_provider_transfer');
    const created = toDay(row.createdOn);
    const processed = row.processedOn === null ? null : toDay(row.processedOn);
    assertEvidence(created <= cutoff && (processed === null || (
      row.status === 'processed' && processed >= created && processed <= cutoff
    )), 'invalid_provider_transfer_period');
    archiveSource(row, documents, 'provider_settlement', row.merchantRef);
    const identity = row.settlementId;
    assertEvidence(!unique.has(identity), 'duplicate_provider_settlement');
    unique.set(identity, { ...row, eligibleFrom: processed ?? created });
  }
  return [...unique.values()];
}

function byTransferReference(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.utr === null) continue;
    const key = row.utr;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function reviewTransfer(transfer, group, entries, coverage, cutoff) {
  if (transfer.status !== 'processed') return 'provider_' + transfer.status;
  if (transfer.utr === null) return 'missing_transfer_reference';
  if (group.length !== 1) return 'ambiguous_transfer_reference';
  if (entries.some(entry => entry.bankRef !== transfer.bankRef)) return 'bank_destination_mismatch';
  if (entries.some(entry => entry.currency !== transfer.currency)) return 'bank_currency_mismatch';
  if (entries.some(entry => entry.posted < transfer.eligibleFrom)) return 'credit_before_transfer';
  if (entries.some(entry => entry.direction === 'debit')) return 'bank_debit_requires_review';
  // Contiguous periods were merged. Only their final interval can cover the report cutoff.
  const last = coverage.get(transfer.bankRef)?.at(-1);
  if (!last || last[0] > transfer.eligibleFrom || last[1] !== cutoff) return 'incomplete_statement_coverage';
  if (entries.length === 0) return 'missing_bank_credit';
  const credit = entries.reduce((total, entry) => total + BigInt(entry.amountMinor), 0n);
  const expected = BigInt(transfer.netMinor);
  if (credit < expected) return 'partial_bank_credit';
  if (credit > expected) return 'excess_bank_credit';
  return 'matched';
}

function reconcileRazorpayBankEvidence(input, { now = new Date() } = {}) {
  keys(input, ['schemaVersion', 'mode', 'asOf', 'reviewerRef', 'transfers', 'statements'], 'invalid_bank_reconciliation_request');
  assertEvidence(input.schemaVersion === 1 && ['synthetic', 'archived_operator_review'].includes(input.mode) &&
    matches(identifier, input.reviewerRef) && Array.isArray(input.transfers) && Array.isArray(input.statements) &&
    (input.mode === 'synthetic' || input.transfers.length > 0 || input.statements.length > 0),
    'invalid_bank_reconciliation_request');
  const cutoff = toDay(input.asOf);
  assertEvidence(cutoff <= Math.floor(now.getTime() / dayMs), 'future_reconciliation_cutoff');
  assertSize(input.transfers.length);
  assertSize(input.statements.length);
  const documents = { byReference: new Map(), byDigest: new Map() };
  const transfers = readTransfers(input.transfers, cutoff, documents);
  const { entries, coverage } = readStatements(input.statements, cutoff, documents);
  const transferGroups = byTransferReference(transfers);
  const bankGroups = byTransferReference(entries);
  const appliedEntries = new Set();
  const currencies = new Map();
  const currencySummary = currency => {
    if (!currencies.has(currency)) currencies.set(currency, {
      currency, processedTransferMinor: 0n, matchedTransferMinor: 0n, unmatchedCreditMinor: 0n, unmatchedDebitMinor: 0n,
      matchedTransfers: 0, transfersInReview: 0, unappliedBankEntries: 0
    });
    return currencies.get(currency);
  };
  const reviewed = transfers.map(transfer => {
    const group = transferGroups.get(transfer.utr) ?? [];
    const candidates = bankGroups.get(transfer.utr) ?? [];
    const outcome = reviewTransfer(transfer, group, candidates, coverage, cutoff);
    const attributed = group.length === 1 && outcome !== 'bank_destination_mismatch' && transfer.status === 'processed' ? candidates : [];
    const summary = currencySummary(transfer.currency);
    if (transfer.status === 'processed') summary.processedTransferMinor += BigInt(transfer.netMinor);
    if (outcome === 'matched') {
      summary.matchedTransfers++;
      summary.matchedTransferMinor += BigInt(transfer.netMinor);
      candidates.forEach(entry => appliedEntries.add(entry));
    } else {
      summary.transfersInReview++;
    }
    return {
      merchantRef: transfer.merchantRef, settlementId: transfer.settlementId, bankRef: transfer.bankRef,
      currency: transfer.currency, providerNetMinor: transfer.netMinor, providerStatus: transfer.status,
      providerCreatedOn: transfer.createdOn, providerProcessedOn: transfer.processedOn,
      outcome, bankEntryCount: candidates.length, sourceDocumentRef: transfer.documentRef,
      bankEntryRefs: attributed.map(entry => entry.entryRef).sort(),
      bankDocumentRefs: [...new Set(attributed.flatMap(entry => [...entry.documents]))].sort()
    };
  });
  const unapplied = [];
  for (const entry of entries) {
    if (appliedEntries.has(entry)) continue;
    const summary = currencySummary(entry.currency);
    summary.unappliedBankEntries++;
    if (entry.direction === 'credit') summary.unmatchedCreditMinor += BigInt(entry.amountMinor);
    else summary.unmatchedDebitMinor += BigInt(entry.amountMinor);
    unapplied.push({
      bankRef: entry.bankRef, entryRef: entry.entryRef, currency: entry.currency, direction: entry.direction,
      amountMinor: entry.amountMinor, postedOn: entry.postedOn, bankDocumentRefs: [...entry.documents].sort()
    });
  }
  return {
    schemaVersion: input.schemaVersion, mode: input.mode, asOf: input.asOf, reviewerRef: input.reviewerRef,
    basis: 'provider_net_and_reviewed_bank_statement',
    sources: [...documents.byReference.values()].sort((first, second) => first.documentRef.localeCompare(second.documentRef)),
    statementCoverage: input.statements.map(({ bankRef, from, through, documentRef }) => ({
      bankRef, from, through, documentRef
    })),
    currencies: [...currencies.values()].sort((first, second) => first.currency.localeCompare(second.currency))
      .map(summary => Object.fromEntries(Object.entries(summary)
        .map(([field, value]) => [field, typeof value === 'bigint' ? value.toString() : value]))),
    transfers: reviewed, unappliedBankEntries: unapplied
  };
}

module.exports = { reconcileRazorpayBankEvidence };
