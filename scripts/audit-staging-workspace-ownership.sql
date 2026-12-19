-- Read-only ownership inventory. Payment actor IDs are historical evidence only.
begin isolation level repeatable read read only;
set local statement_timeout = '12s';

with inventory as (
  select b.id, c.owner_user_id as claim_owner, s.owner_user_id as billing_actor,
    transfer.recipient_user_id as last_transfer_recipient,
    public.workspace_team_role(c.owner_user_id,b.id) as effective_claim_role,
    exists (
      select from public.workspace_team_members m
      where m.brand_id=b.id and m.user_id=c.owner_user_id and m.status='active'
    ) as owner_also_active_member
  from public.brands b
  left join public.client_workspace_owners c on c.brand_id=b.id
  left join public.billing_subscriptions s on s.brand_id=b.id
  left join lateral (
    select t.recipient_user_id
    from public.workspace_ownership_transfer_requests t
    where t.brand_id=b.id and t.accepted_at is not null
    order by t.accepted_at desc, t.id desc
    limit 1
  ) transfer on true
  where b.is_active is true
)
select jsonb_build_object(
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
