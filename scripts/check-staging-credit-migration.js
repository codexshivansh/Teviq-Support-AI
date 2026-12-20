const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { stagingConnection } = require('./test-staging-team-sql');

function creditMigrationSql(includeWorkspaceDetails = false) {
  const sql = readFileSync(join(__dirname, 'check-staging-credit-migration.sql'), 'utf8');
  const setting = "set local teviq.credit_migration_workspace_details = 'off';";
  if (includeWorkspaceDetails && !sql.includes(setting)) {
    throw new Error('The migration inventory must set the workspace detail switch within its read-only transaction.');
  }
  return includeWorkspaceDetails ? sql.replace(setting, setting.replace("'off'", "'on'")) : sql;
}

function main() {
  const { values } = parseArgs({
    options: { 'ca-file': { type: 'string' }, 'workspace-details': { type: 'boolean' } }
  });
  if (!values['ca-file']) throw new Error('Supply --ca-file for the isolated Supabase project.');
  const result = spawnSync('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: creditMigrationSql(values['workspace-details']),
    env: {
      ...stagingConnection(),
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: resolve(values['ca-file'])
    },
    encoding: 'utf8',
    timeout: 25000
  });
  if (result.status !== 0) throw new Error('The isolated credit migration inventory could not be read.');
  console.log(JSON.stringify(JSON.parse(result.stdout), null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { creditMigrationSql };
