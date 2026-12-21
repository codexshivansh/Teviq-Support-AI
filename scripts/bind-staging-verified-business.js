const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { runVerifiedStagingOwnerTransaction } = require('./lib/staging-owner-operator');

function bindingTransaction(apply) {
  return `
\\getenv operator TEVIQ_BOOTSTRAP_OWNER
\\getenv brand TEVIQ_BUSINESS_QA_WORKSPACE
\\getenv business TEVIQ_VERIFIED_BUSINESS
\\getenv workspace_owner TEVIQ_BUSINESS_WORKSPACE_OWNER
\\getenv approval TEVIQ_BUSINESS_APPROVAL
begin;
set local lock_timeout='5s';
set local statement_timeout='10s';
select teviq_billing_private.bind_staging_verified_business(
  :'brand',:'business'::uuid,:'workspace_owner',:'operator',:'approval');
${apply ? 'commit' : 'rollback'};
`;
}

async function bindStagingBusiness({ env, operatorId, primaryEmail, brand, businessId, workspaceOwnerId,
  approvalRef, caFile, apply = false, preflight, run }) {
  if (!/^teviq-billing-qa-[a-f0-9]{12}$/.test(brand || '')
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(businessId || '')
    || !/^user_[A-Za-z0-9]{1,195}$/.test(workspaceOwnerId || '')
    || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(approvalRef || '')
    || typeof apply !== 'boolean') {
    throw new Error('Supply the approved QA workspace, exact owner, canonical business UUID, and opaque approval reference.');
  }

  const outcome = await runVerifiedStagingOwnerTransaction({
    env, ownerId: operatorId, primaryEmail, caFile, input: bindingTransaction(apply), preflight, run,
    parameters: {
      TEVIQ_BUSINESS_QA_WORKSPACE: brand,
      TEVIQ_VERIFIED_BUSINESS: businessId,
      TEVIQ_BUSINESS_WORKSPACE_OWNER: workspaceOwnerId,
      TEVIQ_BUSINESS_APPROVAL: approvalRef
    }
  });
  if (outcome === 'already_bound') return outcome;
  if (outcome === 'bound') return apply ? 'bound' : 'rehearsal_rolled_back';
  const failure = {
    operator_unavailable: 'The verified Clerk operator must be the current staging Platform Owner.',
    workspace_unavailable: 'The exact active workspace and owner claim could not be verified.',
    workspace_binding_conflict: 'The workspace already has a different business binding or approval record.',
    billing_history_requires_review: 'The workspace has billing history and requires a separate backfill decision.',
    approval_conflict: 'The approval reference is already recorded for a different workspace.'
  };
  throw new Error(Object.hasOwn(failure, outcome) ? failure[outcome] : 'Unexpected verified-business binding result.');
}

async function main() {
  const { values } = parseArgs({ options: {
    'operator-user-id': { type: 'string' }, 'operator-primary-email': { type: 'string' },
    'workspace': { type: 'string' }, 'workspace-owner-user-id': { type: 'string' },
    'business-id': { type: 'string' }, 'approval-ref': { type: 'string' },
    'ca-file': { type: 'string' }, 'apply': { type: 'boolean' }
  } });
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  console.log(await bindStagingBusiness({
    env, operatorId: values['operator-user-id'], primaryEmail: values['operator-primary-email'],
    brand: values.workspace, workspaceOwnerId: values['workspace-owner-user-id'],
    businessId: values['business-id'], approvalRef: values['approval-ref'],
    caFile: values['ca-file'], apply: values.apply
  }));
}

if (require.main === module) {
  main().catch(error => {
    console.error('[bind-staging-verified-business]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { bindStagingBusiness, bindingTransaction };
