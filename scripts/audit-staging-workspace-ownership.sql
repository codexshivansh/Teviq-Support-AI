-- Read-only ownership inventory. Payment actor IDs are historical evidence only.
\getenv approved_owner TEVIQ_APPROVED_STAGING_OWNER
begin isolation level repeatable read read only;
set local statement_timeout = '12s';

with active_claims as (
  select b.id, c.owner_user_id as claim_owner, s.owner_user_id as billing_actor,
    c.created_at as claim_created_at,
    case
      when b.id = 'teviq' and c.provisioned_by_user_id = 'system:official-teviq-staging'
        then nullif(:'approved_owner', '')
      when b.id <> 'teviq' and c.provisioned_by_user_id not like 'system:%'
        then c.provisioned_by_user_id
    end as recorded_origin,
    public.workspace_team_role(c.owner_user_id,b.id) as effective_claim_role,
    exists (
      select from public.workspace_team_members m
      where m.brand_id=b.id and m.user_id=c.owner_user_id and m.status='active'
    ) as owner_also_active_member
  from public.brands b
  left join public.client_workspace_owners c on c.brand_id=b.id
  left join public.billing_subscriptions s on s.brand_id=b.id
  where b.is_active is true
), accepted_transfers as (
  select t.*, c.claim_created_at, c.recorded_origin,
    lag(t.recipient_user_id) over by_acceptance as previous_recipient,
    lag(t.accepted_at) over by_acceptance as previous_acceptance,
    lead(t.id) over by_acceptance as next_id
  from public.workspace_ownership_transfer_requests t
  join active_claims c on c.id=t.brand_id
  where t.accepted_at is not null
  window by_acceptance as (partition by t.brand_id order by t.accepted_at, t.id)
), transfer_history as (
  select t.brand_id,
    max(t.recipient_user_id) filter (where t.next_id is null) as last_transfer_recipient,
    bool_and(
      t.owner_user_id is not distinct from coalesce(t.previous_recipient, t.recorded_origin)
      and t.created_at >= coalesce(t.previous_acceptance, t.claim_created_at)
      and t.accepted_at >= t.created_at and t.accepted_at < t.expires_at
      and exists (
        select from public.workspace_team_member_audit a
        where a.brand_id=t.brand_id and a.occurred_at=t.accepted_at
          and a.actor_user_id=t.recipient_user_id and a.member_user_id=t.recipient_user_id
          and a.previous_status='active' and a.new_status='active' and a.new_role='owner'
      )
      and exists (
        select from public.workspace_team_member_audit a
        where a.brand_id=t.brand_id and a.occurred_at=t.accepted_at
          and a.actor_user_id=t.recipient_user_id and a.member_user_id=t.owner_user_id
          and a.previous_status='active' and a.previous_role='owner'
          and a.new_status='removed' and a.new_role='viewer'
      )
    ) as consistent_transfers
  from accepted_transfers t
  group by t.brand_id
), inventory as (
  select c.*, t.last_transfer_recipient,
    case
      when c.claim_owner is null then 'missing_claim'
      when c.effective_claim_role is distinct from 'owner' then 'ineffective_claim'
      when c.recorded_origin is null then 'origin_unverified'
      when t.brand_id is not null then
        case when t.consistent_transfers and t.last_transfer_recipient=c.claim_owner
          then 'recorded_transfer_chain' else 'transfer_history_needs_review' end
      when c.claim_owner=c.recorded_origin and c.id='teviq' then 'approved_official_claim'
      when c.claim_owner=c.recorded_origin then 'matches_provisioning_record'
      else 'no_matching_ownership_history'
    end as ownership_evidence
  from active_claims c
  left join transfer_history t on t.brand_id=c.id
), evidence_counts as (
  select ownership_evidence, count(*) as workspace_count from inventory group by ownership_evidence
)
select jsonb_build_object(
  'ownershipEvidence', coalesce((select jsonb_object_agg(ownership_evidence, workspace_count) from evidence_counts), '{}'::jsonb),
  'officialWorkspaceEvidence', (select ownership_evidence from inventory where id='teviq'),
  'claimsRequiringReview', count(*) filter (
    where ownership_evidence not in ('approved_official_claim', 'matches_provisioning_record', 'recorded_transfer_chain')
  ),
  'activeWorkspaces', count(*),
  'activeOfficialTeviqWorkspace', coalesce(bool_or(id='teviq'),false),
  'activeOfficialTeviqOwnerClaim', coalesce(bool_or(id='teviq' and claim_owner is not null),false),
  'withoutOwnerClaim', count(*) filter (where claim_owner is null),
  'withoutOwnerClaimWithBillingActor', count(*) filter (where claim_owner is null and billing_actor is not null),
  'withOwnerClaim', count(*) filter (where claim_owner is not null),
  'claimOwnerFailsEffectiveRole', count(*) filter (
    where claim_owner is not null and effective_claim_role is distinct from 'owner'
  ),
  'withOwnerClaimWithoutBillingActor', count(*) filter (where claim_owner is not null and billing_actor is null),
  'claimMatchesBillingActor', count(*) filter (where claim_owner=billing_actor),
  'claimDiffersFromBillingActorWithMatchingTransfer', count(*) filter (
    where claim_owner<>billing_actor and claim_owner=last_transfer_recipient
  ),
  'claimDiffersFromBillingActorWithoutMatchingTransfer', count(*) filter (
    where claim_owner<>billing_actor and claim_owner is distinct from last_transfer_recipient
  ),
  'latestAcceptedTransferDiffersFromCurrentClaim', count(*) filter (
    where last_transfer_recipient is not null and claim_owner is distinct from last_transfer_recipient
  ),
  'claimOwnerAlsoActiveTeamMember', count(*) filter (where owner_also_active_member)
) report from inventory;

rollback;
