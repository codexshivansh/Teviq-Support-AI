const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { stagingConnection } = require('./test-staging-team-sql');

const repo = resolve(__dirname, '..');
const migrationPath = 'supabase/migrations';
const checkpoint = '386c4b5d42387ce4da521c1684546b63ed24c804';
const firstCanonicalVersion = '20261208013011';
const historicalAliases = new Map(Object.entries({
  '20261206202124': '0079_wallet_order_recovery.sql',
  '20261207054732': '0080_auditable_funded_usage_split.sql',
  '20261207193327': '20261207123800_request_subscription_cancellation_atomically.sql',
  '20261207193735': '20261207193544_verified_business_trial_lifetime_guard.sql',
  '20261207194344': '20261207194131_guard_paid_renewal_after_cancellation.sql',
  '20261207194756': '20261207194522_resume_cancelled_paid_mandate.sql',
  '20261207195728': '20261207195328_expired_paid_reactivation.sql',
  '20261207200200': '20261207195932_reactivation_plan_snapshot.sql',
  '20261207200628': '20261207200428_used_trial_paid_checkout.sql',
  '20261208011609': '20261208011317_audit_processed_subscription_refunds.sql'
}));
const versionOnlyHistory = new Set([
  '20261218162622', '20261218172350', '20261218172741', '20261218180000',
  '20261218181000', '20261218182000', '20261218183000', '20261218184000',
  '20261218185000', '20261218190000', '20261218191000', '20261218192000',
  '20261218193000', '20261218194000', '20261218195000', '20261218200000',
  '20261218201000', '20261218202000', '20261218203000', '20261218204000',
  '20261218205000', '20261218210000', '20261218211000', '20261218212000',
  '20261218213000', '20261218214000', '20261218215000', '20261218220000'
]);
const filenamePattern = /^(\d{4}|\d{14})_([a-z0-9_]+)\.sql$/;
const defaults = { firstCanonicalVersion, historicalAliases, versionOnlyHistory };

function isForwardMigration(name) {
  return name.endsWith('.sql') && !name.includes('_rollback_');
}

function migrationFile(name, bytes) {
  const match = filenamePattern.exec(name);
  if (!match) throw new Error(`Unexpected migration filename: ${name}`);
  return { name, version: match[1], description: match[2], bytes };
}

function normalizeSql(sql) {
  return sql.replace(/\r\n/g, '\n').trim();
}

function statementsMatch(bytes, statements) {
  // Read back the statements in recorded order. CLI history can omit the
  // separator and surrounding whitespace between top-level statements.
  let remaining = normalizeSql(bytes.toString('utf8'));
  for (const [index, sql] of statements.entries()) {
    if (typeof sql !== 'string') return false;
    const statement = normalizeSql(sql);
    if (!statement || !remaining.startsWith(statement)) return false;
    remaining = remaining.slice(statement.length);
    if (!statement.endsWith(';')) {
      const separator = /^\s*;/.exec(remaining);
      if (!separator && index < statements.length - 1) return false;
      if (separator) remaining = remaining.slice(separator[0].length);
    }
    remaining = remaining.trimStart();
  }
  return remaining === '';
}

function planMigrations({ local, recorded, baseline }, policy = defaults) {
  const currentVersion = recorded.map(row => row.version).sort().at(-1);
  if (!/^\d{14}$/.test(currentVersion || '') || currentVersion < policy.firstCanonicalVersion) {
    throw new Error('Isolated staging migration history is missing its canonical checkpoint.');
  }
  const localByName = new Map(local.map(file => [file.name, file]));
  const localByVersion = new Map();
  for (const file of local.filter(file => file.version.length === 14 && file.version >= policy.firstCanonicalVersion)) {
    if (localByVersion.has(file.version)) throw new Error(`Duplicate forward migration version ${file.version}.`);
    localByVersion.set(file.version, file);
  }
  const mappedNames = new Set();
  const recordedVersions = new Set();
  const versionOnly = [];
  const projected = [];
  for (const row of recorded) {
    if (!/^\d{14}$/.test(row.version) || recordedVersions.has(row.version)) {
      throw new Error('Isolated staging contains an invalid or duplicate recorded migration version.');
    }
    recordedVersions.add(row.version);
    const alias = policy.historicalAliases.get(row.version);
    const file = alias ? localByName.get(alias) : localByVersion.get(row.version);
    if (!file || mappedNames.has(file.name)) throw new Error(`Unmapped staging history version ${row.version}.`);
    if (row.statements !== null && !Array.isArray(row.statements)) {
      throw new Error(`Invalid SQL statement history for ${row.version}.`);
    }
    if (!row.statements?.length) {
      const snapshot = baseline.get(file.name);
      if (alias || !policy.versionOnlyHistory.has(row.version) || !snapshot || !file.bytes.equals(snapshot)) {
        throw new Error(`No SQL text can verify staging history for ${row.version}.`);
      }
      versionOnly.push(row.version);
    } else if (!statementsMatch(file.bytes, row.statements)) {
      throw new Error(`Recorded SQL differs from ${file.name}.`);
    }
    mappedNames.add(file.name);
    projected.push({ name: `${row.version}_${file.description}.sql`, bytes: file.bytes });
  }
  for (const version of policy.historicalAliases.keys()) {
    if (!recordedVersions.has(version)) throw new Error(`Known staging history version ${version} is missing.`);
  }
  for (const name of baseline.keys()) {
    if (!localByName.has(name)) throw new Error(`Missing checkpoint migration ${name}.`);
  }
  const inherited = [];
  const pending = [];
  for (const file of local) {
    if (mappedNames.has(file.name)) continue;
    if (file.version.length === 4 || file.version < policy.firstCanonicalVersion) {
      const snapshot = baseline.get(file.name);
      if (!snapshot || !file.bytes.equals(snapshot)) {
        throw new Error(`Unverified legacy baseline migration ${file.name}.`);
      }
      inherited.push(file.name);
    } else if (baseline.has(file.name) || file.version <= currentVersion) {
      throw new Error(`Staging history has an unrecorded migration before its forward checkpoint: ${file.name}.`);
    } else {
      if (!normalizeSql(file.bytes.toString('utf8'))) throw new Error(`Empty forward migration ${file.name}.`);
      pending.push(file.name);
      projected.push(file);
    }
  }
  return { projected, report: { currentVersion, recorded: recorded.length, aliases: policy.historicalAliases.size,
    versionOnly: versionOnly.sort(), inherited: inherited.length, pending: pending.sort() } };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, maxBuffer: 16 * 1024 * 1024, timeout: 30000, ...options });
  if (result.status !== 0) throw new Error(`${command} could not verify the staging migration plan.`);
  return result.stdout;
}

function baselineFiles() {
  const args = ['ls-tree', '-z', `${checkpoint}:${migrationPath}`];
  const entries = run('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
  return new Map(entries.flatMap(entry => {
    const [info, name] = entry.split('\t');
    return isForwardMigration(name) ? [[name, info.split(' ')[2]]] : [];
  }));
}

function gitBlobId(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function parseJson(text, source) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${source} did not return valid migration metadata.`);
  }
}

function readRecorded(connection) {
  const query = `begin read only;
    select json_agg(json_build_object('version',version,'statements',statements) order by version)
    from supabase_migrations.schema_migrations;
    rollback;`;
  // The full ledger includes migration bodies. Keep the larger transfer
  // budget local to this read so CLI and Git commands retain their deadlines.
  const output = run('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', query],
    { env: connection, encoding: 'utf8', timeout: 90000 });
  const rows = parseJson(output, 'Isolated PostgreSQL');
  if (!Array.isArray(rows)) throw new Error('Could not read the isolated staging migration ledger.');
  return rows;
}

function cliDryRun(projected, connection, expectedMigrations) {
  const directory = mkdtempSync(join(tmpdir(), 'teviq-stage-migrations-'));
  try {
    const target = join(directory, migrationPath);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const file of projected) writeFileSync(join(target, file.name), file.bytes, { mode: 0o600, flag: 'wx' });
    const url = new URL(`postgresql://${connection.PGHOST}:${connection.PGPORT}/`);
    url.username = connection.PGUSER;
    url.pathname = `/${connection.PGDATABASE}`;
    url.searchParams.set('sslmode', connection.PGSSLMODE);
    if (connection.PGSSLROOTCERT) url.searchParams.set('sslrootcert', connection.PGSSLROOTCERT);
    const output = run('npx', ['--no-install', 'supabase', 'db', 'push', `--remote=${url.href}`,
      '--skip-vault', '--dry-run', '--workdir', directory, '--output-format', 'json'],
    { encoding: 'utf8', env: { ...process.env, PGPASSWORD: connection.PGPASSWORD, SUPABASE_DB_PASSWORD: connection.PGPASSWORD } });
    const result = parseJson(output, 'Supabase CLI');
    if (result.dryRun !== true || result.upToDate !== (expectedMigrations.length === 0)
      || JSON.stringify(result.migrations) !== JSON.stringify(expectedMigrations)
      || result.seeds?.length !== 0 || result.roles?.length !== 0) {
      throw new Error('Supabase CLI dry-run does not match the verified migration plan.');
    }
    return { verified: true, migrations: result.migrations };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function readStagingPlan(connection, additional = []) {
  const local = readdirSync(join(repo, migrationPath)).filter(isForwardMigration)
    .map(name => migrationFile(name, readFileSync(join(repo, migrationPath, name))));
  local.push(...additional);
  const byName = new Map(local.map(file => [file.name, file.bytes]));
  const baseline = new Map([...baselineFiles()].map(([name, revision]) => {
    const bytes = byName.get(name);
    if (!bytes || gitBlobId(bytes) !== revision) throw new Error(`Checkpoint migration changed: ${name}.`);
    return [name, bytes];
  }));
  return planMigrations({ local, recorded: readRecorded(connection), baseline });
}

function main() {
  const { values } = parseArgs({ options: { 'cli-dry-run': { type: 'boolean' }, 'ca-file': { type: 'string' } } });
  const env = parse(readFileSync(join(repo, '.env.staging')));
  const connection = stagingConnection(env);
  if (values['ca-file']) {
    connection.PGSSLMODE = 'verify-full';
    connection.PGSSLROOTCERT = resolve(values['ca-file']);
  }
  const { projected, report } = readStagingPlan(connection);
  if (values['cli-dry-run']) report.cliDryRun = cliDryRun(projected, connection, report.pending);
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[check-staging-migration-plan]', error.message);
    process.exitCode = 1;
  }
}

module.exports = { migrationFile, planMigrations, statementsMatch, readStagingPlan, cliDryRun };
