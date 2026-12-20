const { constants } = require('node:fs');
const { open } = require('node:fs/promises');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { reconcileRazorpayBankEvidence } = require('../services/razorpayBankReconciliation.service');

const usage = 'Usage: node scripts/reconcile-razorpay-bank-evidence.js [--archive-dir PATH] < evidence.json';
const maxEvidenceBytes = 64 * 1024 * 1024;

async function readEvidence(stream) {
  if (stream.isTTY) throw new Error(usage);
  let bytes = 0;
  const chunks = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > maxEvidenceBytes) throw new Error('Evidence manifest exceeds the input limit.');
    chunks.push(chunk);
  }
  try {
    const manifest = Buffer.concat(chunks, bytes);
    return { input: JSON.parse(manifest.toString('utf8')), manifestSha256: createHash('sha256').update(manifest).digest('hex') };
  } catch {
    throw new Error('Evidence manifest must be valid JSON.');
  }
}

async function verifyArchive(sources, archiveDir) {
  for (const { documentRef, documentSha256 } of sources) {
    let handle;
    try {
      // Document references are validated single path components, with no symlink traversal.
      handle = await open(join(archiveDir, documentRef), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw new Error('not_regular_file');
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      const after = await handle.stat({ bigint: true });
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
          hash.digest('hex') !== documentSha256) throw new Error('archive_digest_mismatch');
    } catch {
      throw new Error('An archive source is missing, changed, or does not match its digest.');
    } finally {
      await handle?.close();
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const directory = args.length === 2 && args[0] === '--archive-dir' ? args[1] : null;
  if (args.length && !directory) throw new Error(usage);
  const { input, manifestSha256 } = await readEvidence(process.stdin);
  const report = reconcileRazorpayBankEvidence(input);
  if (!directory && report.mode === 'archived_operator_review') {
    throw new Error('Archived review requires the controlled source directory.');
  }
  if (directory) await verifyArchive(report.sources, directory);
  console.log(JSON.stringify({ ...report, manifestSha256, archiveFilesVerified: Boolean(directory && report.sources.length) }, null, 2));
  if (report.transfers.some(transfer => transfer.outcome !== 'matched') || report.unappliedBankEntries.length) {
    process.exitCode = 2;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
