-- An inactive nominee loses their pending actions. The current owner still
-- needs to see and replace or cancel the request that occupies the slot.
create or replace function public.list_workspace_ownership_transfers(p_actor text)
returns table (id uuid, brand_id text, brand_name text, recipient_user_id text,
  direction text, expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select t.id, t.brand_id, b.brand_name, t.recipient_user_id,
    case when t.owner_user_id = p_actor then 'outgoing' else 'incoming' end, t.expires_at
  from public.workspace_ownership_transfer_requests t
  join public.brands b on b.id = t.brand_id and b.is_active
  where p_actor in (t.owner_user_id, t.recipient_user_id)
    and t.accepted_at is null and t.cancelled_at is null and t.expires_at > statement_timestamp()
    and public.workspace_team_role(t.owner_user_id, t.brand_id) = 'owner'
    and (p_actor = t.owner_user_id or exists (
      select from public.workspace_team_members m
      where m.brand_id = t.brand_id and m.user_id = t.recipient_user_id and m.status = 'active'
    ))
  order by t.expires_at, t.id
  limit 100;
$$;

create or replace function public.cancel_workspace_ownership_transfer(p_brand text, p_actor text, p_request uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  pending public.workspace_ownership_transfer_requests%rowtype;
  actor_role text;
begin
  perform 1 from public.brands where id = p_brand for update;
  select * into pending from public.workspace_ownership_transfer_requests
    where id = p_request and brand_id = p_brand for update;
  if not found or pending.accepted_at is not null or p_actor is null then
    return false;
  end if;

  actor_role := public.workspace_team_role(p_actor, p_brand);
  if actor_role is distinct from 'owner' and
    (p_actor <> pending.recipient_user_id or actor_role is null) then
    return false;
  end if;

  if pending.cancelled_at is null then
    update public.workspace_ownership_transfer_requests
      set cancelled_at = clock_timestamp(), cancelled_by = p_actor where id = pending.id;
  end if;
  return true;
end;
$$;

revoke all on function public.list_workspace_ownership_transfers(text),
  public.cancel_workspace_ownership_transfer(text, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_ownership_transfers(text),
  public.cancel_workspace_ownership_transfer(text, text, uuid) to service_role;
