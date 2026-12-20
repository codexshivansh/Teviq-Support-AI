const { spawnSync } = require('node:child_process');
const { statSync } = require('node:fs');
const { resolve } = require('node:path');
const { checkStagingOwnerReadiness } = require('../check-staging-owner-readiness');
const { stagingConnection } = require('../test-staging-team-sql');

function requireApprovalReference(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/.test(value || '')) {
    throw new Error('Supply the private ownership approval reference.');
  }
}

async function runVerifiedStagingOwnerTransaction({ env, ownerId, primaryEmail, caFile, input, parameters = {},
  preflight = checkStagingOwnerReadiness, run = spawnSync }) {
  if (!caFile || !statSync(caFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Supply the isolated Supabase server root certificate file.');
  }
  const connection = stagingConnection(env);
  const identity = await preflight({ env, ownerId, primaryEmail });
  if (!identity.mfaEnrolled) throw new Error('The approved Clerk subject must enroll MFA before provisioning.');
  const result = run('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...parameters,
      ...connection,
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: resolve(caFile),
      TEVIQ_BOOTSTRAP_OWNER: ownerId
    }
  });
  if (result.error?.code === 'ENOENT') throw new Error('Install psql on the operator workstation.');
  if (result.status !== 0) {
    throw new Error('Isolated database operation could not be confirmed. Check connectivity and the root certificate, then retry with the same approval record.');
  }
  return result.stdout?.trim();
}

module.exports = { requireApprovalReference, runVerifiedStagingOwnerTransaction };
