const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { reconcileRazorpayBankEvidence } = require('../services/razorpayBankReconciliation.service');

const from = '2026-11-01';
const through = '2026-11-16';
const now = new Date(through + 'T18:00:00Z');
const digest = value => createHash('sha256').update(value).digest('hex');

function transfer(fields = {}) {
  return {
    merchantRef: 'merchant-1', settlementId: 'setl_Exact', bankRef: 'bank-1', utr: 'QABankabcdef',
    currency: 'INR', netMinor: '90071992547409933', status: 'processed', createdOn: '2026-11-02',
    processedOn: '2026-11-05', documentRef: 'provider-source.json', documentSha256: digest('provider archive'), ...fields
  };
}

function entry(fields = {}) {
  return {
    entryRef: 'entry-1', utr: 'QABankabcdef', direction: 'credit', currency: 'INR',
    amountMinor: '90071992547409933', postedOn: '2026-11-06', ...fields
  };
}

function statement(fields = {}) {
  return {
    bankRef: 'bank-1', from, through, documentRef: 'statement-source.csv',
    documentSha256: digest('statement archive'), entries: [entry()], ...fields
  };
}

function input(fields = {}) {
  return {
    schemaVersion: 1, mode: 'synthetic', asOf: through, reviewerRef: 'qa-ledger-review',
    transfers: [transfer()], statements: [statement()], ...fields
  };
}

const reconcile = data => reconcileRazorpayBankEvidence(data, { now });

test('matches net against split credits once, preserves exact money and documents, excludes raw UTR', () => {
  const first = entry({ amountMinor: '90071992547400000' });
  const second = entry({ entryRef: 'entry-2', amountMinor: '9933' });
  const otherStatement = statement({ documentRef: 'statement-overlap.csv', documentSha256: digest('overlap'),
    from: '2026-11-06', entries: [first] });
  const result = reconcile(input({ statements: [statement({ entries: [first, second] }), otherStatement] }));
  assert.deepEqual(result.transfers[0], {
    merchantRef: 'merchant-1', settlementId: 'setl_Exact', bankRef: 'bank-1',
    currency: 'INR', providerNetMinor: '90071992547409933', providerStatus: 'processed',
    providerCreatedOn: '2026-11-02', providerProcessedOn: '2026-11-05',
    outcome: 'matched', bankEntryCount: 2, sourceDocumentRef: 'provider-source.json',
    bankEntryRefs: ['entry-1', 'entry-2'], bankDocumentRefs: ['statement-overlap.csv', 'statement-source.csv']
  });
  assert.deepEqual(result.unappliedBankEntries, []);
  assert.deepEqual(result.currencies, [{
    currency: 'INR', processedTransferMinor: '90071992547409933', matchedTransferMinor: '90071992547409933',
    unmatchedCreditMinor: '0', unmatchedDebitMinor: '0', matchedTransfers: 1, transfersInReview: 0, unappliedBankEntries: 0
  }]);
  assert.equal(result.sources.length, 3);
  assert.equal(result.statementCoverage.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /QABankabcdef/);
});

test('keeps provider status, missing UTR and amount-only bank entries out of matched cash', () => {
  const scenarios = [
    [{ status: 'created', processedOn: null }, [entry()], 'provider_created'],
    [{ status: 'failed', processedOn: null }, [entry()], 'provider_failed'],
    [{ utr: null }, [entry()], 'missing_transfer_reference'],
    [{}, [], 'missing_bank_credit'],
    [{}, [entry({ utr: null })], 'missing_bank_credit'],
    [{}, [entry({ utr: 'DifferentReference' })], 'missing_bank_credit'],
    [{}, [entry({ amountMinor: '90071992547409932' })], 'partial_bank_credit'],
    [{}, [entry({ amountMinor: '90071992547409934' })], 'excess_bank_credit'],
    [{}, [entry({ postedOn: '2026-11-04' })], 'credit_before_transfer']
  ];
  for (const [facts, entries, outcome] of scenarios) {
    const result = reconcile(input({ transfers: [transfer(facts)], statements: [statement({ entries })] }));
    assert.equal(result.transfers[0].outcome, outcome);
    assert.equal(result.currencies[0].matchedTransferMinor, '0', outcome);
    assert.equal(result.unappliedBankEntries.length, entries.length, outcome);
  }
});

test('held after a later bank debit, and isolates wrong destination or currency', () => {
  const reversed = reconcile(input({ statements: [statement({ entries: [
    entry(), entry({ direction: 'debit', entryRef: 'reversal-1', postedOn: through, amountMinor: '100' })
  ] })] }));
  assert.equal(reversed.transfers[0].outcome, 'bank_debit_requires_review');
  assert.equal(reversed.currencies[0].unmatchedDebitMinor, '100');
  assert.equal(reversed.currencies[0].matchedTransferMinor, '0');

  const wrongCurrency = reconcile(input({ statements: [statement({ entries: [entry({ currency: 'USD' })] })] }));
  assert.equal(wrongCurrency.transfers[0].outcome, 'bank_currency_mismatch');
  assert.deepEqual(wrongCurrency.currencies.map(row => [row.currency, row.matchedTransferMinor, row.unmatchedCreditMinor]), [
    ['INR', '0', '0'], ['USD', '0', '90071992547409933']
  ]);

  const wrongBank = reconcile(input({ statements: [statement({ bankRef: 'other-bank' })] }));
  assert.equal(wrongBank.transfers[0].outcome, 'bank_destination_mismatch');
  assert.deepEqual(wrongBank.transfers[0].bankEntryRefs, []);
  assert.equal(wrongBank.unappliedBankEntries[0].bankRef, 'other-bank');
});

test('prevents a bank credit from serving multiple settlements or account aliases', () => {
  const duplicateReference = transfer({ settlementId: 'setl_Second', merchantRef: 'merchant-2',
    documentRef: 'provider-second.json', documentSha256: digest('second') });
  const ambiguous = reconcile(input({ transfers: [transfer(), duplicateReference] }));
  assert.deepEqual(ambiguous.transfers.map(row => row.outcome), ['ambiguous_transfer_reference', 'ambiguous_transfer_reference']);
  assert.equal(ambiguous.currencies[0].unmatchedCreditMinor, '90071992547409933');
  assert.deepEqual(ambiguous.transfers[1].bankEntryRefs, []);
  assert.throws(() => reconcile(input({ transfers: [transfer(), { ...duplicateReference, settlementId: 'setl_Exact' }] })),
    /duplicate_provider_settlement/);
  assert.throws(() => reconcile(input({ statements: [statement(), statement({ bankRef: 'bank-2' })] })),
    /archive_reference_changed/);
  assert.throws(() => reconcile(input({ statements: [statement(), statement({ through: '2026-11-09' })] })),
    /duplicate_statement_source/);
  assert.throws(() => reconcile(input({ statements: [statement(), statement({ documentRef: 'copy.csv' })] })),
    /duplicate_archive_document/);
  assert.throws(() => reconcile(input({ statements: [statement({
    documentRef: 'provider-source.json', documentSha256: digest('provider archive')
  })] })), /archive_reference_changed/);
});

test('matches original-currency transfers separately and never combines currency amounts', () => {
  const result = reconcile(input({
    transfers: [transfer(), transfer({ settlementId: 'setl_USD', utr: 'qaUSDsameBank', currency: 'USD', netMinor: '100' })],
    statements: [statement({ entries: [entry(), entry({ entryRef: 'entry-2', utr: 'qaUSDsameBank', currency: 'USD',
      amountMinor: '100' })] })]
  }));
  assert.deepEqual(result.transfers.map(row => row.outcome), ['matched', 'matched']);
  assert.deepEqual(result.currencies.map(row => [row.currency, row.matchedTransferMinor]), [
    ['INR', '90071992547409933'], ['USD', '100']
  ]);
});

test('requires continuous statement coverage through cutoff and preserves overlapping export identity', () => {
  const older = statement({ through: '2026-11-12' });
  const later = statement({ from: '2026-11-14', documentRef: 'statement-recent.csv',
    documentSha256: digest('later'), entries: [] });
  assert.equal(reconcile(input({ statements: [older, later] })).transfers[0].outcome, 'incomplete_statement_coverage');
  assert.equal(reconcile(input({ statements: [older] })).transfers[0].outcome, 'incomplete_statement_coverage');
  assert.equal(reconcile(input({ statements: [older, { ...later, from: '2026-11-13' }] })).transfers[0].outcome, 'matched');
  assert.throws(() => reconcile(input({ statements: [older, {
    ...later, from: '2026-11-05', entries: [entry({ amountMinor: '1' })]
  }] })), /conflicting_bank_entry/);
});

test('rejects invalid dates, minor units, paths and raw provider fields', () => {
  assert.throws(() => reconcile(input({ asOf: '2026-11-17' })), /future_reconciliation_cutoff/);
  assert.throws(() => reconcile(input({ statements: [statement({ from: '2026-02-30' })] })), /invalid_evidence_date/);
  assert.throws(() => reconcile(input({ transfers: [transfer({ netMinor: 42 })] })), /invalid_provider_transfer/);
  assert.throws(() => reconcile(input({ statements: [statement({ entries: [entry({ amountMinor: '-1' })] })] })),
    /invalid_bank_entry/);
  assert.throws(() => reconcile(input({ transfers: [transfer({ documentRef: '../foreign.json' })] })), /invalid_archive_reference/);
  assert.throws(() => reconcile(input({ transfers: [transfer({ amount: 100 })] })), /invalid_provider_transfer/);
  assert.throws(() => reconcile(input({ statements: [statement({ from: '2026-11-08' })] })), /bank_entry_outside_statement/);
  assert.throws(() => reconcile(input({ mode: 'archived_operator_review', transfers: [], statements: [] })),
    /invalid_bank_reconciliation_request/);
});

test('reconciles a 10,000-entry deposit batch without dropping matched or unrelated entries', () => {
  const count = 10_000;
  const reformat = n => String(n).padStart(5, '0');
  const transfers = Array.from({ length: count - 1 }, (_, n) =>
    transfer({ settlementId: 'setl_qa' + n, utr: 'fixture' + reformat(n), netMinor: '100' }));
  const entries = Array.from({ length: count }, (_, n) =>
    entry({ entryRef: 'fixture-entry-' + n, utr: 'fixture' + reformat(n), amountMinor: '100' }));
  const result = reconcile(input({ transfers, statements: [statement({ entries })] }));
  assert.equal(result.transfers.length, count - 1);
  assert.equal(result.currencies[0].matchedTransfers, count - 1);
  assert.equal(result.currencies[0].matchedTransferMinor, '999900');
  assert.deepEqual(result.unappliedBankEntries.map(row => row.entryRef), ['fixture-entry-9999']);
  assert.equal(result.currencies[0].unmatchedCreditMinor, '100');
});

test('archive operator mode verifies original file bytes and keeps report private and traceable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'teviq-bank-evidence-'));
  try {
    writeFileSync(join(directory, 'provider-source.json'), 'provider archive', { mode: 0o600 });
    writeFileSync(join(directory, 'statement-source.csv'), 'statement archive', { mode: 0o600 });
    const mode = 'archived_operator_review';
    function run(data, args = ['--archive-dir', directory]) {
      return spawnSync(process.execPath, [join(__dirname, 'reconcile-razorpay-bank-evidence.js'), ...args],
        { input: JSON.stringify(data), encoding: 'utf8', timeout: 5000 });
    }
    const manifest = input({ mode });
    assert.equal(run(manifest, []).status, 1);
    const archived = run(manifest);
    assert.equal(archived.status, 0, archived.stderr);
    const report = JSON.parse(archived.stdout);
    assert.equal(report.archiveFilesVerified, true);
    assert.equal(report.manifestSha256, digest(JSON.stringify(manifest)));
    assert.equal(report.transfers[0].outcome, 'matched');
    assert.doesNotMatch(archived.stdout, /QABankabcdef/);

    const partial = run(input({ mode, statements: [statement({ entries: [entry({ amountMinor: '100' })] })] }));
    assert.equal(partial.status, 2);
    assert.equal(JSON.parse(partial.stdout).transfers[0].outcome, 'partial_bank_credit');
    const fake = run(input(), []);
    assert.equal(fake.status, 0);
    assert.equal(JSON.parse(fake.stdout).archiveFilesVerified, false);

    writeFileSync(join(directory, 'statement-source.csv'), 'changed');
    const modified = run(manifest);
    assert.equal(modified.status, 1);
    assert.equal(modified.stdout, '');
    assert.doesNotMatch(modified.stderr, /statement-source\.csv|QABankabcdef/);

    symlinkSync(join(directory, 'provider-source.json'), join(directory, 'provider-link.json'));
    const symlink = run(input({ mode, transfers: [transfer({ documentRef: 'provider-link.json' })] }));
    assert.equal(symlink.status, 1);
    assert.equal(symlink.stdout, '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
