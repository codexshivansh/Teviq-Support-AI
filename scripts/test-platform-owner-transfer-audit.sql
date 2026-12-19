do $$
declare
  owner_id text := 'qa-transfer-owner-' || gen_random_uuid();
  recipient_id text := 'qa-transfer-recipient-' || gen_random_uuid();
  observer_id text := 'qa-transfer-observer-' || gen_random_uuid();
  cancelled_id uuid;
  accepted_id uuid;
  events jsonb;
  transfer_events jsonb;
  acceptance_event jsonb;
  earlier jsonb;
begin
  insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at)
  values
    (owner_id, 'platform_owner', 'active', 'fixture-verifier', 'isolated transfer owner', now()),
    (recipient_id, 'technical_admin', 'active', 'fixture-verifier', 'isolated transfer nominee', now()),
    (observer_id, 'support_staff', 'active', 'fixture-verifier', 'isolated transfer observer', now());

  set local role service_role;
  cancelled_id := public.request_platform_team_owner_transfer(owner_id, recipient_id);
  if cancelled_id is null
    or public.request_platform_team_owner_transfer(owner_id, recipient_id) is distinct from cancelled_id
    or public.cancel_platform_team_owner_transfer(observer_id, cancelled_id)
    or not public.cancel_platform_team_owner_transfer(recipient_id, cancelled_id)
    or not public.cancel_platform_team_owner_transfer(recipient_id, cancelled_id)
  then raise exception 'Transfer cancellation setup or replay failed'; end if;

  accepted_id := public.request_platform_team_owner_transfer(owner_id, recipient_id);
  if accepted_id is null or accepted_id = cancelled_id
    or public.accept_platform_team_owner_transfer(observer_id, accepted_id)
    or not public.accept_platform_team_owner_transfer(recipient_id, accepted_id)
    or not public.accept_platform_team_owner_transfer(recipient_id, accepted_id)
    or public.cancel_platform_team_owner_transfer(owner_id, accepted_id)
  then raise exception 'Transfer acceptance setup or replay failed'; end if;

  if public.list_platform_team_audit(observer_id,null,null) is not null
    or public.list_platform_team_audit(owner_id,null,null) is not null
    or public.list_platform_team_audit(recipient_id,now(),null) is not null
  then raise exception 'Unexpected access to owner audit history'; end if;

  events := public.list_platform_team_audit(recipient_id,null,null);
  select jsonb_agg(event order by position) into transfer_events
  from jsonb_array_elements(events) with ordinality as entry(event,position)
  where event->>'transferId' in (cancelled_id::text, accepted_id::text);

  if jsonb_array_length(transfer_events) is distinct from 4
    or (select count(distinct event->>'eventId') from jsonb_array_elements(transfer_events) as event) <> 4
    or not transfer_events @> jsonb_build_array(
      jsonb_build_object('transferId',cancelled_id,'eventId',cancelled_id,
        'action','platform.ownership_transfer.requested','actorId',owner_id,'fromUserId',owner_id,'toUserId',recipient_id),
      jsonb_build_object('transferId',cancelled_id,'action','platform.ownership_transfer.cancelled',
        'actorId',recipient_id,'fromUserId',owner_id,'toUserId',recipient_id),
      jsonb_build_object('transferId',accepted_id,'eventId',accepted_id,'action','platform.ownership_transfer.requested',
        'actorId',owner_id,'fromUserId',owner_id,'toUserId',recipient_id),
      jsonb_build_object('transferId',accepted_id,'action','platform.ownership_transfer.accepted',
        'actorId',recipient_id,'fromUserId',owner_id,'toUserId',recipient_id)
    )
  then raise exception 'Ownership audit omitted, duplicated or misattributed an event'; end if;

  acceptance_event := transfer_events->0;
  earlier := public.list_platform_team_audit(recipient_id,
    (acceptance_event->>'occurredAt')::timestamptz, (acceptance_event->>'eventId')::uuid);
  if acceptance_event->>'action' is distinct from 'platform.ownership_transfer.accepted'
    or earlier @> jsonb_build_array(acceptance_event)
    or not earlier @> (transfer_events - 0)
  then raise exception 'Ownership audit cursor omitted older events or repeated the anchor'; end if;

  reset role;
  if has_function_privilege('anon','public.list_platform_team_audit(text,timestamptz,uuid)','execute')
    or has_function_privilege('authenticated','public.list_platform_team_audit(text,timestamptz,uuid)','execute')
    or has_table_privilege('service_role','public.platform_team_owner_transfers','UPDATE')
  then raise exception 'Ownership audit or transfer rows have unexpected grants'; end if;
end $$;
