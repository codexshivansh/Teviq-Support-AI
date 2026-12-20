const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { stagingConnection } = require('./test-staging-team-sql');

const env = stagingConnection();
const source = randomBytes(32).toString('hex');
const id = randomBytes(16).toString('hex');
const closedDay = "(now() at time zone 'Asia/Kolkata')::date - ";
const entries = JSON.stringify([{
  entryType: 'payment', entityId: 'pay_' + id, currency: 'INR', amountMinor: '10000',
  creditMinor: '9700', debitMinor: '0', feeMinor: '300', taxMinor: '45',
  onHold: false, settled: true, createdAt: 1738380000, settledAt: 1738390000,
  settlementId: 'setl_' + id, paymentId: null, orderId: null
}]);

function sql(query, serviceRole = false) {
  return new Promise((resolve, reject) => {
    const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'];
    const child = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000 });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(errors.replaceAll(env.PGPASSWORD, '[redacted]').trim() || 'Isolated PostgreSQL session failed.'));
    });
    const role = serviceRole ? 'set local role service_role;' : '';
    child.stdin.end(`begin; set local statement_timeout='15s'; ${role}\n${query}\ncommit;`);
  });
}

async function concurrent(requests) {
  const results = await Promise.allSettled(requests);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return results.map(result => JSON.parse(result.value));
}

const reconcile = date => sql(`select public.reconcile_razorpay_test_settlement_report('${source}',
  ${closedDay}${date},$entries$${entries}$entries$::jsonb,true);`, true);

async function run() {
  try {
    const sameDay = await concurrent(Array.from({ length: 6 }, () => reconcile(2)));
    assert.ok(sameDay.every(report => report.recordedRevision === 1 && !report.reportNeedsReview));
    assert.equal(await sql(`select count(*) from public.razorpay_test_settlement_reports
      where source_key_fingerprint='${source}' and report_day=${closedDay}2;`), '1');

    const acrossDays = await concurrent([reconcile(3), reconcile(4)]);
    assert.ok(acrossDays.every(report => report.reportNeedsReview && report.currencies[0].creditMinor === null));
    assert.equal(await sql(`select count(*) from public.razorpay_test_settlement_reports
      where source_key_fingerprint='${source}';`), '3');
    console.log('PASS concurrent settlement replays preserve one snapshot; repeated evidence on other days is held.');
  } finally {
    const cleaned = await sql(`with removed as (delete from public.razorpay_test_settlement_reports
      where source_key_fingerprint='${source}' returning id) select count(*) from removed;`);
    const remaining = await sql(`select count(*) from public.razorpay_test_settlement_reports
      where source_key_fingerprint='${source}';`);
    assert.equal(remaining, '0');
    assert.equal(await sql(`select count(*) from public.razorpay_test_settled_entry_keys
      where source_key_fingerprint='${source}';`), '0');
    console.log(`Removed ${cleaned} isolated synthetic settlement snapshots.`);
  }
}

if (require.main === module) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
