const { spawnSync } = require('node:child_process');
const { readFileSync, statSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { checkStagingOwnerReadiness } = require('./check-staging-owner-readiness');
const { stagingConnection } = require('./test-staging-team-sql');

function bootstrapTransaction(apply) {
  return `
\\getenv owner_id TEVIQ_BOOTSTRAP_OWNER
\\getenv verified_by TEVIQ_BOOTSTRAP_VERIFIER
\\getenv approval_ref TEVIQ_BOOTSTRAP_APPROVAL
begin isolation level read committed;
set local lock_timeout = '5s';
set local statement_timeout = '10s';
lock table public.platform_team_members in share row exclusive mode;
with first_owner as (
  insert into public.platform_team_members (
    user_id, role, status, verified_by, verification_reference, verified_at
  )
  select :'owner_id', 'platform_owner', 'active', :'verified_by', :'approval_ref', clock_timestamp()
  where not exists (select 1 from public.platform_team_members)
  returning 1
)
select case
  when exists (select 1 from first_owner) then 'inserted'
  when exists (
    select 1 from public.platform_team_members
    where user_id = :'owner_id' and role = 'platform_owner' and status = 'active'
      and verified_by = :'verified_by' and verification_reference = :'approval_ref'
      and verified_at <= statement_timestamp()
  ) then 'already-provisioned'
  else 'platform-membership-exists'
end;
${apply ? 'commit' : 'rollback'};
`;
}

async function provisionStagingOwner({ env, ownerId, primaryEmail, verifiedBy, approvalRef, caFile, apply = false,
  preflight = checkStagingOwnerReadiness, run = spawnSync }) {
  const auditReference = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
  if (!auditReference.test(verifiedBy || '') || !auditReference.test(approvalRef || '')) {
    throw new Error('Supply the approved verifier and private ownership evidence reference.');
  }
  if (typeof apply !== 'boolean') throw new Error('Invalid provisioning mode.');
  if (!caFile || !statSync(caFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Supply the isolated Supabase server root certificate file.');
  }
  const connection = stagingConnection(env);
  const identity = await preflight({ env, ownerId, primaryEmail });
  if (!identity.mfaEnrolled) throw new Error('The approved Clerk subject must enroll MFA before provisioning.');
  const result = run('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: bootstrapTransaction(apply),
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...connection,
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: resolve(caFile),
      TEVIQ_BOOTSTRAP_OWNER: ownerId,
      TEVIQ_BOOTSTRAP_VERIFIER: verifiedBy,
      TEVIQ_BOOTSTRAP_APPROVAL: approvalRef
    }
  });
  if (result.error?.code === 'ENOENT') throw new Error('Install psql on the operator workstation.');
  if (result.status !== 0) {
    throw new Error('Isolated database operation could not be confirmed. Check connectivity and the root certificate, then retry with the same approval record.');
  }
  const outcome = result.stdout?.trim();
  if (outcome === 'platform-membership-exists') {
    throw new Error('Platform membership already exists. Use the protected transfer process or obtain an operator review.');
  }
  if (outcome !== 'inserted' && outcome !== 'already-provisioned') {
    throw new Error('Unexpected database result. Rerun the read-only ownership check before proceeding.');
  }
  if (outcome === 'already-provisioned') return outcome;
  return apply ? 'provisioned' : 'rehearsal-rolled-back';
}

async function main() {
  const { values } = parseArgs({ options: {
    'owner-user-id': { type: 'string' }, 'primary-email': { type: 'string' },
    'verified-by': { type: 'string' }, 'approval-ref': { type: 'string' },
    'ca-file': { type: 'string' }, 'apply': { type: 'boolean' }
  } });
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  const result = await provisionStagingOwner({ env, ownerId: values['owner-user-id'], primaryEmail: values['primary-email'],
    verifiedBy: values['verified-by'], approvalRef: values['approval-ref'], caFile: values['ca-file'], apply: values.apply });
  console.log(result);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[provision-staging-platform-owner]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { provisionStagingOwner, bootstrapTransaction };
