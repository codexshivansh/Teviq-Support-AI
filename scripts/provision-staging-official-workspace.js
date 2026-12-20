const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { requireApprovalReference, runVerifiedStagingOwnerTransaction } = require('./lib/staging-owner-operator');

function workspaceTransaction(apply) {
  return `
\\getenv owner_id TEVIQ_BOOTSTRAP_OWNER
begin isolation level read committed;
set local lock_timeout = '5s';
set local statement_timeout = '10s';
select pg_advisory_xact_lock(hashtextextended('teviq:official-workspace-provision', 0)) as acquired \\gset
-- Record the server-side operator as the provisioner. The approved owner keeps
-- their independent self-service provisioning history and its uniqueness check.
with eligibility as materialized (
  select case
    when exists (
      select 1 from public.brands as brand join public.client_workspace_owners as claim on claim.brand_id = brand.id
      where brand.id = 'teviq' and brand.is_active and claim.owner_user_id = :'owner_id'
    ) then 'already-provisioned'
    when exists (select 1 from public.brands where id = 'teviq') then 'workspace-conflict'
    when exists (
      select 1 from public.client_workspace_owners where provisioned_by_user_id = 'system:official-teviq-staging'
    ) then 'operator-provisioner-conflict'
    when exists (select 1 from public.knowledge_chunks where brand_id = 'teviq')
      or exists (select 1 from public.knowledge_documents where brand_id = 'teviq')
      or exists (select 1 from public.structured_knowledge where brand_id = 'teviq')
      or exists (select 1 from public.chat_logs where brand_id = 'teviq')
      or exists (select 1 from public.conversation_states where brand_id = 'teviq')
      or exists (select 1 from public.conversation_handoffs where brand_id = 'teviq')
      or exists (select 1 from public.ai_trial_limits where brand_id = 'teviq')
      then 'orphaned-workspace-data'
    else 'create'
  end as outcome
), created_workspace as (
  insert into public.brands (id, brand_name, brand_category, support_language, is_active)
  select 'teviq', 'Teviq', 'Software', 'English', true from eligibility where outcome = 'create'
  returning id
), created_claim as (
  insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
  select :'owner_id', id, 'system:official-teviq-staging' from created_workspace
  returning brand_id
)
select coalesce((select brand_id from created_claim), (select outcome from eligibility));
${apply ? 'commit' : 'rollback'};
`;
}

async function provisionOfficialWorkspace({ env, ownerId, primaryEmail, approvalRef, caFile, apply = false,
  preflight, run }) {
  requireApprovalReference(approvalRef);
  if (typeof apply !== 'boolean') throw new Error('Invalid provisioning mode.');
  const outcome = await runVerifiedStagingOwnerTransaction({ env, ownerId, primaryEmail, caFile,
    input: workspaceTransaction(apply), preflight, run });
  if (outcome === 'workspace-conflict') throw new Error('The official workspace already exists with different ownership or is inactive. Review its history before proceeding.');
  if (outcome === 'operator-provisioner-conflict') throw new Error('The reserved official staging provisioner already has another workspace claim. Review that claim before proceeding.');
  if (outcome === 'orphaned-workspace-data') throw new Error('The reserved official workspace has preexisting data. Verify its ownership before provisioning.');
  if (outcome === 'already-provisioned') return outcome;
  if (outcome !== 'teviq') throw new Error('Unexpected database result. Rerun the read-only ownership check before proceeding.');
  return apply ? 'provisioned' : 'rehearsal-rolled-back';
}

async function main() {
  const { values } = parseArgs({ options: {
    'owner-user-id': { type: 'string' }, 'primary-email': { type: 'string' },
    'approval-ref': { type: 'string' }, 'ca-file': { type: 'string' }, 'apply': { type: 'boolean' }
  } });
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  const result = await provisionOfficialWorkspace({ env, ownerId: values['owner-user-id'],
    primaryEmail: values['primary-email'], approvalRef: values['approval-ref'], caFile: values['ca-file'], apply: values.apply });
  console.log(result);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[provision-staging-official-workspace]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { provisionOfficialWorkspace, workspaceTransaction };
