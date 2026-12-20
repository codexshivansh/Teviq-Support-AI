create or replace function public.accept_workspace_ownership_transfer(
  p_brand text, p_actor text, p_request uuid, p_fingerprint text, p_checked_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  transfer public.workspace_ownership_transfer_requests%rowtype;
  recipient_role text;
  action_at timestamptz;
  current_fingerprint text;
  paid_workspace boolean;
begin
  if p_actor is null then return 'unavailable'; end if;

  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  paid_workspace := found;
  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found then return 'unavailable'; end if;

  select * into transfer from public.workspace_ownership_transfer_requests
    where id = p_request and brand_id = p_brand and recipient_user_id = p_actor for update;
  if not found then return 'unavailable'; end if;

  if transfer.accepted_at is not null then
    if public.workspace_team_role(p_actor, p_brand) = 'owner' then return 'accepted'; end if;
    return 'unavailable';
  end if;

  if transfer.cancelled_at is not null
    or public.workspace_team_role(transfer.owner_user_id, p_brand) is distinct from 'owner' then
    return 'unavailable';
  end if;

  select role into recipient_role from public.workspace_team_members
    where brand_id = p_brand and user_id = p_actor and status = 'active' for update;
  if not found then return 'unavailable'; end if;

  -- A first subscription can commit while acceptance waits for the brand lock.
  -- Retry with the paid handoff instead of locking the new row in reverse order.
  if not paid_workspace and exists (
    select from public.billing_subscriptions where brand_id = p_brand
  ) then
    return 'billing_handoff_required';
  end if;

  -- Signed refund and dispute reconciliation locks the manual recharge row.
  -- Wait for any verified wallet adjustment before checking transfer blockers.
  if paid_workspace then
    perform 1 from public.ai_wallet_recharges
    where brand_id = p_brand and status in ('order_created', 'paid', 'refunded')
    order by id for share;
  end if;

  action_at := clock_timestamp();
  if transfer.expires_at <= action_at then return 'unavailable'; end if;

  if exists (select from public.ai_wallet_alert_emails
    where brand_id = p_brand and status = 'queued' and payload_fingerprint is not null) then
    return 'wallet_alert_delivery_pending';
  end if;

  if paid_workspace then
    if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$'
      or p_checked_at is null or p_checked_at > action_at
      or p_checked_at <= action_at - interval '2 minutes' then
      return 'billing_handoff_required';
    end if;
    if public.workspace_transfer_billing_blockers(p_brand, transfer.owner_user_id) is distinct from '{}'::text[] then
      return 'billing_handoff_required';
    end if;
    current_fingerprint := public.workspace_transfer_billing_snapshot(p_brand, transfer.owner_user_id)->>'fingerprint';
    if current_fingerprint is distinct from p_fingerprint then return 'subscription_billing_state_changed'; end if;
  elsif exists (select from public.billing_orders where brand_id = p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id = p_brand) then
    return 'billing_handoff_required';
  end if;

  update public.client_workspace_owners set owner_user_id = p_actor
    where brand_id = p_brand and owner_user_id = transfer.owner_user_id;
  if not found then return 'unavailable'; end if;

  insert into public.workspace_team_members (brand_id, user_id, role, status)
  values (p_brand, transfer.owner_user_id, 'viewer', 'removed')
  on conflict (brand_id, user_id) do update set role = 'viewer', status = 'removed';

  delete from public.workspace_team_permission_overrides
    where brand_id = p_brand and user_id in (p_actor, transfer.owner_user_id);
  perform public.clear_workspace_team_assignments(p_brand, p_actor, transfer.owner_user_id, action_at);

  update public.workspace_ownership_transfer_requests
    set accepted_at = action_at, accepted_billing_fingerprint = current_fingerprint,
      accepted_billing_checked_at = case when current_fingerprint is not null then p_checked_at end
    where id = transfer.id;
  insert into public.workspace_team_member_audit
    (brand_id, actor_user_id, member_user_id, previous_status, new_status, previous_role, new_role, occurred_at)
  values
    (p_brand, p_actor, p_actor, 'active', 'active', recipient_role, 'owner', action_at),
    (p_brand, p_actor, transfer.owner_user_id, 'active', 'removed', 'owner', 'viewer', action_at);
  return 'accepted';
end;
$$;
