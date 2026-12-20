const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { stagingConnection } = require('./test-staging-team-sql');

function main() {
  const { values } = parseArgs({ options: { 'ca-file': { type: 'string' } } });
  if (!values['ca-file']) throw new Error('Supply --ca-file for the isolated Supabase project.');
  const result = spawnSync('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: readFileSync(join(__dirname, 'check-staging-credit-migration.sql'), 'utf8'),
    env: { ...stagingConnection(), PGSSLMODE: 'verify-full', PGSSLROOTCERT: resolve(values['ca-file']) },
    encoding: 'utf8',
    timeout: 25000
  });
  if (result.status !== 0) throw new Error('The isolated credit migration inventory could not be read.');
  console.log(JSON.stringify(JSON.parse(result.stdout), null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
