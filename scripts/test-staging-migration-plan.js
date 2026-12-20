const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { stagingConnection } = require('./test-staging-team-sql');
const { migrationFile, planMigrations, statementsMatch, readStagingPlan, cliDryRun } = require('./check-staging-migration-plan');

const file = (name, sql) => migrationFile(name, Buffer.from(sql));
const legacy = file('0001_workspace_baseline.sql', 'create table example(id integer);');
const aliases = file('0002_original_wallet.sql', 'alter table example add column label text;');
const first = file('20261208013011_team_baseline.sql', 'select 1;\n\nselect \'text; literal\';\n');
const versionOnly = file('20261218162622_team_access.sql', 'select 2;');
const pending = file('20261221000000_next_change.sql', 'select 3;');
const policy = { firstCanonicalVersion: first.version,
  historicalAliases: new Map([['20261207054732', aliases.name]]), versionOnlyHistory: new Set([versionOnly.version]) };
const baseline = new Map([legacy, aliases, first, versionOnly].map(source => [source.name, source.bytes]));
const recorded = [
  { version: '20261207054732', statements: [aliases.bytes.toString()] },
  { version: first.version, statements: ['select 1', "select 'text; literal'"] },
  { version: versionOnly.version, statements: [] }
];
const local = [legacy, aliases, first, versionOnly, pending];
const plan = overrides => planMigrations({ local, recorded, baseline, ...overrides }, policy);

const result = plan();
assert.deepEqual(result.report, { currentVersion: versionOnly.version, recorded: 3, aliases: 1,
  versionOnly: [versionOnly.version], inherited: 1, pending: [pending.name] });
assert.deepEqual(result.projected.map(source => source.name), [
  '20261207054732_original_wallet.sql', first.name, versionOnly.name, pending.name
]);

assert.equal(statementsMatch(first.bytes, recorded[1].statements), true);
assert.equal(statementsMatch(first.bytes, ['select 1;', "select 'text; literal';"]), true);
assert.equal(statementsMatch(first.bytes, ['select 1', "select 'text;literal'"]), false);
assert.equal(statementsMatch(first.bytes, ['select 1']), false);
assert.equal(statementsMatch(Buffer.from('select 12;'), ['select 1', '2']), false);
assert.equal(statementsMatch(Buffer.from('do $$\nbegin\n  perform 1;\nend $$;'), ['do $$\nbegin\n  perform 1;\nend $$']), true);
assert.throws(() => plan({ recorded: [{ ...recorded[0], statements: ['alter table example add column different text;'] }, ...recorded.slice(1)] }),
  /Recorded SQL differs/);
assert.throws(() => plan({ recorded: recorded.slice(1) }), /Known staging history version .* is missing/);
assert.throws(() => plan({ recorded: [...recorded, { version: '20261220000000', statements: ['select 5;'] }] }), /Unmapped/);
assert.throws(() => plan({ recorded: recorded.filter(row => row.version !== first.version) }), /unrecorded migration/);
assert.throws(() => plan({ recorded: recorded.map(row => row.version === first.version ? { ...row, statements: null } : row) }), /No SQL text/);
assert.throws(() => plan({ local: local.map(source => source === versionOnly ? file(versionOnly.name, 'select 99;') : source) }), /No SQL text/);
assert.throws(() => plan({ local: [...local, file('0003_unknown.sql', '')] }), /Unverified legacy baseline/);
assert.throws(() => plan({ local: [...local, file('9999_unknown.sql', 'select 9;')] }), /Unverified legacy baseline/);
assert.throws(() => plan({ local: [...local, file('20261222000000_empty.sql', '  ')] }), /Empty forward migration/);
assert.throws(() => plan({ local: local.filter(source => source !== legacy) }), /Missing checkpoint migration/);
assert.throws(() => plan({ local: [...local, file('20261218000000_unknown.sql', 'select 4;')] }), /unrecorded migration/);
assert.throws(() => plan({ local: [...local, file(`${pending.version}_other.sql`, 'select 5;')] }), /Duplicate forward migration/);
console.log('PASS staging migration plans, exact historical aliases, version-only checkpoint and forward-only guards.');

const { values } = parseArgs({ options: { live: { type: 'boolean' } } });
if (values.live) {
  const connection = stagingConnection();
  const current = readStagingPlan(connection);
  assert.deepEqual(cliDryRun(current.projected, connection, current.report.pending), {
    verified: true, migrations: current.report.pending
  });
  const probe = file('20990101000000_teviq_dry_run_validation.sql', 'select 1;\n');
  const planned = readStagingPlan(connection, [probe]);
  assert.deepEqual(planned.report.pending, [...current.report.pending, probe.name]);
  assert.deepEqual(cliDryRun(planned.projected, connection, planned.report.pending), {
    verified: true, migrations: planned.report.pending
  });
  const after = readStagingPlan(connection);
  assert.deepEqual(after.report, current.report);
  console.log('PASS isolated Supabase CLI dry-runs with and without a projected migration. Staging history unchanged.');
}
