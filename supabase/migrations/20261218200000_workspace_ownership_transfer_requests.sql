create table public.workspace_ownership_transfer_requests (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete restrict,
  owner_user_id text not null,
  recipient_user_id text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > created_at),
  accepted_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text,
  check (owner_user_id <> recipient_user_id),
  check (accepted_at is null or cancelled_at is null),
  check ((cancelled_at is null) = (cancelled_by is null))
);
create unique index workspace_ownership_transfer_requests_pending_idx
  on public.workspace_ownership_transfer_requests (brand_id)
  where accepted_at is null and cancelled_at is null;
alter table public.workspace_ownership_transfer_requests enable row level security;
revoke all on public.workspace_ownership_transfer_requests from public, anon, authenticated, service_role;

create function public.request_workspace_ownership_transfer(p_brand text, p_actor text, p_recipient text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  pending public.workspace_ownership_transfer_requests%rowtype;
  action_at timestamptz;
  request_id uuid;
begin
  if p_actor is null or p_recipient is null or p_actor = p_recipient then return null; end if;

  perform 1 from public.brands where id = p_brand for update;
  if public.workspace_team_role(p_actor, p_brand) is distinct from 'owner'
    or not exists (select from public.workspace_team_members
      where brand_id = p_brand and user_id = p_recipient and status = 'active') then
    return null;
  end if;

  action_at := clock_timestamp();
  select * into pending from public.workspace_ownership_transfer_requests
    where brand_id = p_brand and accepted_at is null and cancelled_at is null for update;
  if found then
    if pending.owner_user_id = p_actor and pending.expires_at > action_at then
      if pending.recipient_user_id = p_recipient then return pending.id; end if;
      return null;
    end if;
    update public.workspace_ownership_transfer_requests
      set cancelled_at = action_at, cancelled_by = p_actor where id = pending.id;
  end if;

  insert into public.workspace_ownership_transfer_requests
    (brand_id, owner_user_id, recipient_user_id, created_at, expires_at)
  values (p_brand, p_actor, p_recipient, action_at, action_at + interval '24 hours')
  returning id into request_id;
  return request_id;
end;
$$;

create function public.cancel_workspace_ownership_transfer(p_brand text, p_actor text, p_request uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  pending public.workspace_ownership_transfer_requests%rowtype;
begin
  perform 1 from public.brands where id = p_brand for update;
  select * into pending from public.workspace_ownership_transfer_requests
    where id = p_request and brand_id = p_brand for update;
  if not found or pending.accepted_at is not null or p_actor is null
     or (p_actor <> pending.recipient_user_id and
         public.workspace_team_role(p_actor, p_brand) is distinct from 'owner') then
    return false;
  end if;

  if pending.cancelled_at is null then
    update public.workspace_ownership_transfer_requests
      set cancelled_at = clock_timestamp(), cancelled_by = p_actor where id = pending.id;
  end if;
  return true;
end;
$$;

revoke all on function public.request_workspace_ownership_transfer(text, text, text),
  public.cancel_workspace_ownership_transfer(text, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.request_workspace_ownership_transfer(text, text, text),
  public.cancel_workspace_ownership_transfer(text, text, uuid) to service_role;
