-- Ownership is read from the existing verified claim until protected transfer
-- can update that authority and the team model in the same transaction.
create table public.workspace_team_members (
  brand_id text not null references public.brands(id) on delete restrict,
  user_id text not null check (btrim(user_id) <> ''),
  role text not null check (role in ('admin', 'manager', 'agent', 'viewer')),
  status text not null check (status in ('active', 'suspended', 'removed')),
  created_at timestamptz not null default now(),
  primary key (brand_id, user_id)
);

create index workspace_team_members_active_user_idx
  on public.workspace_team_members(user_id, brand_id) where status = 'active';

alter table public.workspace_team_members enable row level security;
revoke all on public.workspace_team_members from public, anon, authenticated, service_role;
grant select on public.workspace_team_members to service_role;

-- The caller supplies the Clerk subject from a verified server session.
-- Resolve against current database state on each request.
create function public.workspace_team_role(p_user_id text, p_brand_id text)
returns text language sql stable security invoker set search_path = '' as $$
  select case
    when exists (
      select 1 from public.client_workspace_owners
      where brand_id = p_brand_id and owner_user_id = p_user_id
    ) then 'owner'
    else (
      select role from public.workspace_team_members
      where brand_id = p_brand_id and user_id = p_user_id and status = 'active'
    )
  end
  from public.brands
  where id = p_brand_id and is_active is true;
$$;
revoke all on function public.workspace_team_role(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_role(text, text) to service_role;

create function public.list_workspace_team_access(p_user_id text)
returns table (brand_id text, brand_name text, role text)
language sql stable security invoker set search_path = '' as $$
  with candidates as (
    select owners.brand_id
    from public.client_workspace_owners as owners
    where owners.owner_user_id = p_user_id
    union
    select members.brand_id
    from public.workspace_team_members as members
    where members.user_id = p_user_id and members.status = 'active'
  )
  select brands.id, brands.brand_name, public.workspace_team_role(p_user_id, brands.id)
  from candidates
  join public.brands as brands on brands.id = candidates.brand_id
  where brands.is_active is true
  order by brands.brand_name, brands.id;
$$;
revoke all on function public.list_workspace_team_access(text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_access(text) to service_role;

-- Team entitlements are keyed to the immutable billing plan version.
create table public.workspace_team_plan_entitlements (
  plan_version text primary key,
  seat_limit integer not null check (seat_limit >= 1),
  custom_permissions boolean not null,
  advanced_analytics boolean not null
);

insert into public.workspace_team_plan_entitlements
  (plan_version, seat_limit, custom_permissions, advanced_analytics)
values ('starter-test-v1', 3, false, false),
       ('standard-test-v1', 5, true, false),
       ('growth-test-v1', 10, true, true);

alter table public.workspace_team_plan_entitlements enable row level security;
revoke all on public.workspace_team_plan_entitlements from public, anon, authenticated, service_role;
grant select on public.workspace_team_plan_entitlements to service_role;

-- New paid seat allocations require a current verified paid cycle. The plan
-- version comes from the subscription updated by verified billing transitions.
create function public.workspace_team_paid_entitlements(p_brand_id text)
returns table (plan_version text, seat_limit integer, custom_permissions boolean, advanced_analytics boolean)
language sql stable security invoker set search_path = '' as $$
  select plan.plan_version, plan.seat_limit, plan.custom_permissions, plan.advanced_analytics
  from public.billing_subscriptions as subscription
  join public.workspace_team_plan_entitlements as plan using (plan_version)
  where subscription.brand_id = p_brand_id
    and not subscription.review_required
    and subscription.paid_until > statement_timestamp()
    and exists (
      select 1 from public.ai_usage_cycles as cycle
      where cycle.brand_id = subscription.brand_id
        and cycle.subscription_id = subscription.id
        and cycle.cycle_kind = 'paid'
        and cycle.period_start <= statement_timestamp()
        and cycle.period_end = subscription.paid_until
    );
$$;
revoke all on function public.workspace_team_paid_entitlements(text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_paid_entitlements(text) to service_role;

create table public.workspace_team_invitations (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete restrict,
  inviter_user_id text not null,
  email text not null check (email = lower(btrim(email)) and length(email) between 3 and 254),
  role text not null check (role in ('admin', 'manager', 'agent', 'viewer')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at = created_at + interval '48 hours'),
  accepted_at timestamptz,
  accepted_user_id text,
  revoked_at timestamptz,
  revoked_by text,
  check ((accepted_at is null) = (accepted_user_id is null)),
  check ((revoked_at is null) = (revoked_by is null)),
  check (accepted_at is null or revoked_at is null)
);

create index workspace_team_invitations_open_idx
  on public.workspace_team_invitations (brand_id, expires_at)
  where accepted_at is null and revoked_at is null;

alter table public.workspace_team_invitations enable row level security;
revoke all on public.workspace_team_invitations from public, anon, authenticated, service_role;

-- Call while holding the workspace lock when making an allocation decision.
create function public.workspace_team_seats_claimed(
  p_brand_id text, p_owner text, p_at timestamptz
)
returns bigint language sql stable security invoker set search_path = '' as $$
  select 1 + (
    select count(*) from public.workspace_team_members
    where brand_id = p_brand_id and status = 'active' and user_id <> p_owner
  ) + (
    select count(*) from public.workspace_team_invitations
    where brand_id = p_brand_id and accepted_at is null and revoked_at is null and expires_at > p_at
  );
$$;
revoke all on function public.workspace_team_seats_claimed(text, text, timestamptz)
  from public, anon, authenticated, service_role;

create function public.reserve_workspace_team_invitation(
  p_brand_id text, p_actor text, p_email text, p_role text, p_token_hash text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  invitation_id uuid;
  action_at timestamptz;
  paid_through timestamptz;
  capacity integer;
begin
  -- Check authority again after locking. Take locks in billing order.
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  action_at := clock_timestamp();
  select seat_limit into capacity from public.workspace_team_paid_entitlements(p_brand_id);
  if capacity is null or paid_through is null or paid_through <= action_at then
    raise exception using errcode = 'PT409', message = 'team_paid_cycle_required';
  end if;

  if exists (
    select 1 from public.workspace_team_invitations
    where brand_id = p_brand_id and email = p_email
      and accepted_at is null and revoked_at is null and expires_at > action_at
  ) then
    raise exception using errcode = 'PT409', message = 'team_invitation_exists';
  end if;

  if public.workspace_team_seats_claimed(p_brand_id, p_actor, action_at) >= capacity then
    raise exception using errcode = 'PT409', message = 'team_seat_limit_reached';
  end if;

  insert into public.workspace_team_invitations
    (brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at)
  values (p_brand_id, p_actor, p_email, p_role, p_token_hash, action_at, action_at + interval '48 hours')
  returning id into invitation_id;
  return invitation_id;
end;
$$;
revoke all on function public.reserve_workspace_team_invitation(text, text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.reserve_workspace_team_invitation(text, text, text, text, text)
  to service_role;

-- Verified addresses are supplied only by the authenticated server.
create function public.accept_workspace_team_invitation(
  p_token_hash text, p_user_id text, p_verified_emails text[]
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  invitation public.workspace_team_invitations%rowtype;
  action_at timestamptz;
  paid_through timestamptz;
  capacity integer;
begin
  select * into invitation from public.workspace_team_invitations where token_hash = p_token_hash;
  if not found or coalesce(p_user_id, '') = ''
     or not coalesce(invitation.email = any(p_verified_emails), false) then
    return null;
  end if;

  -- Match reservation and billing lock order before re-reading invite state.
  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = invitation.brand_id for update;
  perform 1 from public.brands where id = invitation.brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = invitation.brand_id and owner_user_id = invitation.inviter_user_id for update;
  if not found or public.workspace_team_role(invitation.inviter_user_id, invitation.brand_id)
      is distinct from 'owner' then
    return null;
  end if;

  select * into invitation from public.workspace_team_invitations where token_hash = p_token_hash for update;
  action_at := clock_timestamp();
  if not found or invitation.revoked_at is not null or invitation.accepted_at is not null
     or invitation.expires_at <= action_at
     or invitation.inviter_user_id = p_user_id
     or not coalesce(invitation.email = any(p_verified_emails), false)
     or exists (
       select 1 from public.workspace_team_members
       where brand_id = invitation.brand_id and user_id = p_user_id
     ) then
    return null;
  end if;

  select seat_limit into capacity from public.workspace_team_paid_entitlements(invitation.brand_id);
  if capacity is null or paid_through is null or paid_through <= action_at
     or public.workspace_team_seats_claimed(invitation.brand_id, invitation.inviter_user_id, action_at) > capacity then
    return null;
  end if;

  insert into public.workspace_team_members (brand_id, user_id, role, status, created_at)
  values (invitation.brand_id, p_user_id, invitation.role, 'active', action_at);
  update public.workspace_team_invitations
  set accepted_at = action_at, accepted_user_id = p_user_id
  where id = invitation.id;
  return invitation.brand_id;
end;
$$;
revoke all on function public.accept_workspace_team_invitation(text, text, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.accept_workspace_team_invitation(text, text, text[])
  to service_role;

create function public.revoke_workspace_team_invitation(
  p_brand_id text, p_actor text, p_invitation_id uuid
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  invitation public.workspace_team_invitations%rowtype;
begin
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  -- Revocation can release a reservation even when the subscription has expired.
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select * into invitation from public.workspace_team_invitations
    where id = p_invitation_id and brand_id = p_brand_id for update;
  if not found or invitation.accepted_at is not null then
    return false;
  end if;
  if invitation.revoked_at is not null then
    return true;
  end if;

  update public.workspace_team_invitations
  set revoked_at = clock_timestamp(), revoked_by = p_actor
  where id = invitation.id;
  return true;
end;
$$;
revoke all on function public.revoke_workspace_team_invitation(text, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.revoke_workspace_team_invitation(text, text, uuid)
  to service_role;

create function public.list_workspace_team_pending_invitations(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', invitation.id,
    'email', invitation.email,
    'role', invitation.role,
    'expiresAt', invitation.expires_at
  ) order by invitation.created_at, invitation.id), '[]'::jsonb)
  from public.workspace_team_invitations as invitation
  where invitation.brand_id = p_brand_id
    and invitation.accepted_at is null and invitation.revoked_at is null
    and invitation.expires_at > statement_timestamp()
  having public.workspace_team_role(p_user_id, p_brand_id) = 'owner';
$$;
revoke all on function public.list_workspace_team_pending_invitations(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_pending_invitations(text, text)
  to service_role;

create function public.replace_workspace_team_invitation(
  p_brand_id text, p_actor text, p_invitation_id uuid, p_token_hash text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  invitation public.workspace_team_invitations%rowtype;
begin
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  perform 1 from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  select * into invitation from public.workspace_team_invitations
    where id = p_invitation_id and brand_id = p_brand_id for update;
  if not found or invitation.accepted_at is not null or invitation.revoked_at is not null
     or not public.revoke_workspace_team_invitation(p_brand_id, p_actor, p_invitation_id) then
    return null;
  end if;

  -- Reuse the reservation check. A failure rolls back revocation as well.
  return public.reserve_workspace_team_invitation(
    p_brand_id, p_actor, invitation.email, invitation.role, p_token_hash
  );
end;
$$;
revoke all on function public.replace_workspace_team_invitation(text, text, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.replace_workspace_team_invitation(text, text, uuid, text)
  to service_role;

-- Reuse the existing channel/customer key and support-data erasure paths.
alter table public.conversation_handoffs add column assigned_user_id text;
alter table public.conversation_handoff_actions
  add column action_kind text not null default 'handoff' check (action_kind in ('handoff', 'assignment')),
  add column previous_assignee_id text,
  add column new_assignee_id text;

create index conversation_handoffs_assignee_idx
  on public.conversation_handoffs (brand_id, assigned_user_id)
  where assigned_user_id is not null;

create table public.workspace_team_member_audit (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete restrict,
  actor_user_id text not null,
  member_user_id text not null,
  previous_status text not null,
  new_status text not null,
  previous_role text,
  new_role text,
  check ((previous_role is null) = (new_role is null)),
  occurred_at timestamptz not null
);

create index workspace_team_member_audit_brand_idx
  on public.workspace_team_member_audit (brand_id, occurred_at desc, id);

alter table public.workspace_team_member_audit enable row level security;
revoke all on public.workspace_team_member_audit from public, anon, authenticated, service_role;

create function public.clear_workspace_team_assignments(
  p_brand_id text, p_actor text, p_member text, p_at timestamptz
)
returns void language sql security invoker set search_path = '' as $$
  with cleared as (
    update public.conversation_handoffs
    set assigned_user_id = null, updated_at = p_at
    where brand_id = p_brand_id and assigned_user_id = p_member
    returning brand_id, channel, customer_id, paused
  )
  insert into public.conversation_handoff_actions
    (brand_id, channel, customer_id, actor_id, paused, action_kind, previous_assignee_id)
  select brand_id, channel, customer_id, p_actor, paused, 'assignment', p_member from cleared;
$$;
revoke all on function public.clear_workspace_team_assignments(text, text, text, timestamptz)
  from public, anon, authenticated, service_role;

create function public.change_workspace_team_member_status(
  p_brand_id text, p_actor text, p_member text, p_status text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  previous_status text;
  paid_through timestamptz;
  capacity integer;
  action_at timestamptz;
begin
  if p_status is null or p_status not in ('active', 'suspended', 'removed')
     or p_actor = p_member
     or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select status into previous_status from public.workspace_team_members
    where brand_id = p_brand_id and user_id = p_member for update;
  if not found then
    return false;
  end if;
  if previous_status = p_status then
    return true;
  end if;
  if previous_status = 'removed' then
    return false;
  end if;

  action_at := clock_timestamp();
  if p_status = 'active' then
    select seat_limit into capacity from public.workspace_team_paid_entitlements(p_brand_id);
    if capacity is null or paid_through is null or paid_through <= action_at then
      raise exception using errcode = 'PT409', message = 'team_paid_cycle_required';
    end if;
    if public.workspace_team_seats_claimed(p_brand_id, p_actor, action_at) >= capacity then
      raise exception using errcode = 'PT409', message = 'team_seat_limit_reached';
    end if;
  end if;

  update public.workspace_team_members set status = p_status
    where brand_id = p_brand_id and user_id = p_member;
  if p_status in ('suspended', 'removed') then
    perform public.clear_workspace_team_assignments(p_brand_id, p_actor, p_member, action_at);
  end if;
  insert into public.workspace_team_member_audit
    (brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at)
  values (p_brand_id, p_actor, p_member, previous_status, p_status, action_at);
  return true;
end;
$$;
revoke all on function public.change_workspace_team_member_status(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.change_workspace_team_member_status(text, text, text, text)
  to service_role;

create function public.set_workspace_team_conversation_handoff(
  p_brand_id text, p_channel text, p_customer_id text, p_actor_id text, p_paused boolean, p_manual_reply boolean default false
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  result jsonb;
begin
  -- Serialize authorization with membership changes before mutating the handoff.
  perform 1 from public.brands where id = p_brand_id for update;
  actor_role := public.workspace_team_role(p_actor_id, p_brand_id);
  if actor_role is null then
    return null;
  end if;
  if actor_role not in ('owner', 'admin', 'manager') and not (
    actor_role = 'agent' and p_manual_reply is true and p_paused is true and exists (
      select 1 from public.conversation_handoffs
      where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id
        and assigned_user_id = p_actor_id
    )
  ) then
    return null;
  end if;

  perform public.set_conversation_handoff(p_brand_id, p_channel, p_customer_id, p_actor_id, p_paused);
  select jsonb_build_object('paused', paused, 'owner_id', owner_id, 'updated_at', updated_at)
  into result from public.conversation_handoffs
  where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id;
  return result;
end;
$$;
revoke all on function public.set_workspace_team_conversation_handoff(text, text, text, text, boolean, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_workspace_team_conversation_handoff(text, text, text, text, boolean, boolean)
  to service_role;

create function public.assign_workspace_team_conversation(
  p_brand_id text, p_channel text, p_customer_id text, p_actor text, p_assignee text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  previous_assignee text;
  actor_role text;
  assignee_role text;
  currently_paused boolean;
begin
  perform 1 from public.brands where id = p_brand_id for update;
  actor_role := public.workspace_team_role(p_actor, p_brand_id);
  if actor_role is null or actor_role not in ('owner', 'admin', 'manager')
     or not exists (
       select 1 from public.chat_logs
       where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id
     ) then
    return false;
  end if;
  if p_assignee is not null then
    assignee_role := public.workspace_team_role(p_assignee, p_brand_id);
    if assignee_role is null or assignee_role not in ('owner', 'admin', 'manager', 'agent') then
      return false;
    end if;
  end if;

  select assigned_user_id into previous_assignee from public.conversation_handoffs
  where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id for update;
  if previous_assignee is not distinct from p_assignee then
    return true;
  end if;

  insert into public.conversation_handoffs (brand_id, channel, customer_id, assigned_user_id)
  values (p_brand_id, p_channel, p_customer_id, p_assignee)
  on conflict (brand_id, channel, customer_id) do update
    set assigned_user_id = excluded.assigned_user_id, updated_at = clock_timestamp()
  returning paused into currently_paused;
  insert into public.conversation_handoff_actions
    (brand_id, channel, customer_id, actor_id, paused, action_kind, previous_assignee_id, new_assignee_id)
  values
    (p_brand_id, p_channel, p_customer_id, p_actor, currently_paused, 'assignment', previous_assignee, p_assignee);
  return true;
end;
$$;
revoke all on function public.assign_workspace_team_conversation(text, text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.assign_workspace_team_conversation(text, text, text, text, text)
  to service_role;

alter table public.chat_logs
  add column actor_user_id text check (
    actor_user_id is null or (source is not distinct from 'human_agent' and btrim(actor_user_id) <> '')
  );

create function public.list_workspace_team_conversation_rows(
  p_brand_id text, p_actor text, p_since timestamptz, p_channel text, p_scope text, p_limit integer
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when access.role in ('owner', 'admin', 'manager', 'agent')
      and p_scope in ('all', 'mine', 'unassigned')
    then coalesce((
      select jsonb_agg(to_jsonb(rows) order by rows.created_at desc, rows.id desc)
      from (
        select log.id, log.customer_id, log.message, log.reply, log.detected_intent,
          log.escalated, log.created_at, log.is_fallback, log.channel, log.source,
          log.provider_message_id, log.actor_user_id, handoff.assigned_user_id
        from public.chat_logs as log
        left join public.conversation_handoffs as handoff
          on handoff.brand_id = log.brand_id and handoff.channel = log.channel
          and handoff.customer_id = log.customer_id
        where log.brand_id = p_brand_id
          and (p_since is null or log.created_at >= p_since)
          and (p_channel is null or log.channel = p_channel)
          and (access.role <> 'agent' or handoff.assigned_user_id = p_actor)
          and (p_scope <> 'mine' or handoff.assigned_user_id = p_actor)
          and (p_scope <> 'unassigned' or handoff.assigned_user_id is null)
        order by log.created_at desc, log.id desc
        limit greatest(1, least(coalesce(p_limit, 1000), 1000))
      ) rows
    ), '[]'::jsonb)
  end
  from (select public.workspace_team_role(p_actor, p_brand_id) as role) access;
$$;
revoke all on function public.list_workspace_team_conversation_rows(text, text, timestamptz, text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_conversation_rows(text, text, timestamptz, text, text, integer)
  to service_role;

create function public.workspace_team_agent_assigned(
  p_brand_id text, p_channel text, p_customer_id text, p_actor text
)
returns boolean language sql stable security invoker set search_path = '' as $$
  select coalesce(public.workspace_team_role(p_actor, p_brand_id) = 'agent', false)
    and exists (
      select 1 from public.conversation_handoffs where brand_id = p_brand_id
        and channel = p_channel and customer_id = p_customer_id and assigned_user_id = p_actor
    );
$$;
revoke all on function public.workspace_team_agent_assigned(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_agent_assigned(text, text, text, text) to service_role;

create function public.change_workspace_team_member_role(
  p_brand_id text, p_actor text, p_member text, p_role text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  member public.workspace_team_members%rowtype;
  action_at timestamptz;
begin
  if p_role is null or p_role not in ('admin', 'manager', 'agent', 'viewer')
     or p_actor = p_member
     or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
  where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select * into member from public.workspace_team_members
  where brand_id = p_brand_id and user_id = p_member and status in ('active', 'suspended')
  for update;
  if not found then
    return false;
  end if;
  if member.role = p_role then
    return true;
  end if;

  action_at := clock_timestamp();
  update public.workspace_team_members set role = p_role
  where brand_id = p_brand_id and user_id = p_member;
  if p_role = 'viewer' then
    perform public.clear_workspace_team_assignments(p_brand_id, p_actor, p_member, action_at);
  end if;
  insert into public.workspace_team_member_audit (
    brand_id, actor_user_id, member_user_id, previous_status, new_status,
    previous_role, new_role, occurred_at
  ) values (
    p_brand_id, p_actor, p_member, member.status, member.status,
    member.role, p_role, action_at
  );
  return true;
end;
$$;
revoke all on function public.change_workspace_team_member_role(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.change_workspace_team_member_role(text, text, text, text) to service_role;

create table public.workspace_team_permission_overrides (
  brand_id text not null,
  user_id text not null,
  permission text not null check (permission in ('analytics.read', 'knowledge.read')),
  allowed boolean not null,
  primary key (brand_id, user_id, permission),
  foreign key (brand_id, user_id) references public.workspace_team_members(brand_id, user_id) on delete restrict
);

alter table public.workspace_team_permission_overrides enable row level security;
revoke all on public.workspace_team_permission_overrides from public, anon, authenticated, service_role;

alter table public.workspace_team_member_audit
  add column permission text,
  add column previous_permission_allowed boolean,
  add column new_permission_allowed boolean;

-- Conversation history and manual reply authorization use the base role.
-- Subscription restrictions here affect non-conversation team resources.
create function public.workspace_team_operational_role(p_user_id text, p_brand_id text)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when access.role = 'owner' then 'owner'
    when access.role is not null and (
      exists (select 1 from public.workspace_team_paid_entitlements(p_brand_id))
      or exists (
        select 1
        from public.billing_subscriptions as subscription
        join public.ai_usage_cycles as cycle on cycle.subscription_id = subscription.id
          and cycle.brand_id = subscription.brand_id and cycle.cycle_kind = 'trial'
        where subscription.brand_id = p_brand_id and not subscription.review_required
          and subscription.paid_until is null and subscription.access_started_at is not null
          and subscription.cancel_requested_at is null and subscription.cancelled_at is null
          and cycle.period_start = subscription.access_started_at
          and cycle.period_end = least(subscription.trial_ends_at, subscription.access_started_at + interval '72 hours')
          and cycle.period_start <= statement_timestamp() and cycle.period_end > statement_timestamp()
      )
      or public.billing_grace_eligible(p_brand_id, 'widget')
    ) then access.role
  end
  from (select public.workspace_team_role(p_user_id, p_brand_id) as role) access;
$$;
revoke all on function public.workspace_team_operational_role(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_operational_role(text, text) to service_role;

-- Only explicitly delegable resource permissions are evaluated here.
create function public.workspace_team_read_allowed(p_brand_id text, p_user_id text, p_permission text)
returns boolean language sql stable security definer set search_path = '' as $$
  select case
    when access.role is null or p_permission is null
      or p_permission not in ('analytics.read', 'knowledge.read') then false
    when access.role = 'owner' then true
    else coalesce((
      select override.allowed from public.workspace_team_permission_overrides override
      join public.workspace_team_paid_entitlements(p_brand_id) plan on plan.custom_permissions
      where override.brand_id = p_brand_id and override.user_id = p_user_id
        and override.permission = p_permission
        and (not override.allowed or access.role in ('admin', 'manager', 'viewer'))
    ), case p_permission
      when 'analytics.read' then access.role in ('admin', 'manager')
      when 'knowledge.read' then access.role = 'admin'
    end)
  end
  from (select public.workspace_team_operational_role(p_user_id, p_brand_id) as role) access;
$$;
revoke all on function public.workspace_team_read_allowed(text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_read_allowed(text, text, text) to service_role;

create function public.set_workspace_team_read_override(
  p_brand_id text, p_actor text, p_member text, p_permission text, p_allowed boolean
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  member public.workspace_team_members%rowtype;
  old_value boolean;
  paid_through timestamptz;
begin
  if p_permission is null or p_permission not in ('analytics.read', 'knowledge.read')
     or p_actor = p_member
     or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select * into member from public.workspace_team_members
    where brand_id = p_brand_id and user_id = p_member and status in ('active', 'suspended') for update;
  if not found or (p_allowed is true and member.role not in ('admin', 'manager', 'viewer')) then
    return false;
  end if;
  if p_allowed is not null and (paid_through is null or paid_through <= clock_timestamp() or not exists (
    select 1 from public.workspace_team_paid_entitlements(p_brand_id) where custom_permissions
  )) then
    raise exception using errcode = 'PT409', message = 'team_custom_permissions_unavailable';
  end if;

  select allowed into old_value from public.workspace_team_permission_overrides
    where brand_id = p_brand_id and user_id = p_member and permission = p_permission;
  if old_value is not distinct from p_allowed then
    return true;
  end if;
  if p_allowed is null then
    delete from public.workspace_team_permission_overrides
      where brand_id = p_brand_id and user_id = p_member and permission = p_permission;
  else
    insert into public.workspace_team_permission_overrides (brand_id, user_id, permission, allowed)
      values (p_brand_id, p_member, p_permission, p_allowed)
      on conflict (brand_id, user_id, permission) do update set allowed = excluded.allowed;
  end if;

  insert into public.workspace_team_member_audit (
    brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at,
    permission, previous_permission_allowed, new_permission_allowed
  ) values (
    p_brand_id, p_actor, p_member, member.status, member.status, clock_timestamp(),
    p_permission, old_value, p_allowed
  );
  return true;
end;
$$;
revoke all on function public.set_workspace_team_read_override(text, text, text, text, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_workspace_team_read_override(text, text, text, text, boolean) to service_role;

create function public.list_workspace_team_member_audit(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.workspace_team_role(p_user_id, p_brand_id) = 'owner'
    then coalesce((
      select jsonb_agg(to_jsonb(event) order by event.occurred_at desc, event.id)
      from (
        select id, actor_user_id, member_user_id, previous_status, new_status,
          previous_role, new_role, occurred_at,
          permission, previous_permission_allowed, new_permission_allowed
        from public.workspace_team_member_audit
        where brand_id = p_brand_id
        order by occurred_at desc, id
        limit 100
      ) event
    ), '[]'::jsonb)
  end;
$$;
revoke all on function public.list_workspace_team_member_audit(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_member_audit(text, text) to service_role;


create table public.workspace_team_downgrade_retention (
  replacement_id uuid primary key references public.billing_mandate_replacements(id) on delete restrict,
  brand_id text not null references public.brands(id) on delete restrict,
  owner_user_id text not null,
  retained_user_ids text[] not null,
  updated_at timestamptz not null default now()
);
alter table public.workspace_team_downgrade_retention enable row level security;
revoke all on public.workspace_team_downgrade_retention from public, anon, authenticated, service_role;

create function public.set_workspace_team_downgrade_retention(
  p_brand_id text, p_actor text, p_replacement_id uuid, p_member_ids text[]
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  target public.billing_mandate_replacements%rowtype;
  capacity integer;
begin
  if p_member_ids is null or cardinality(p_member_ids) > 9
     or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select * into subscription from public.billing_subscriptions
    where brand_id = p_brand_id for update;
  if not found then return false; end if;
  select * into target from public.billing_mandate_replacements
    where id = p_replacement_id and subscription_id = subscription.id for update;
  if not found or target.downgrade_plan is null or target.closed_at is not null
     or target.cancel_requested_at is not null or target.activated_at is not null
     or target.downgrade_owner_user_id is distinct from p_actor
     or target.scheduled_start_at is distinct from subscription.paid_until
     or target.scheduled_start_at <= clock_timestamp() then
    return false;
  end if;

  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select seat_limit into capacity from public.workspace_team_plan_entitlements
    where plan_version = target.plan_version;
  if capacity is null or cardinality(p_member_ids) > capacity - 1 or cardinality(p_member_ids) <> (
    select count(*) from public.workspace_team_members
    where brand_id = p_brand_id and status = 'active' and user_id <> p_actor and user_id = any(p_member_ids)
  ) then
    return false;
  end if;

  insert into public.workspace_team_downgrade_retention
    (replacement_id, brand_id, owner_user_id, retained_user_ids)
  values (target.id, p_brand_id, p_actor, p_member_ids)
  on conflict (replacement_id) do update set owner_user_id = excluded.owner_user_id,
    retained_user_ids = excluded.retained_user_ids, updated_at = clock_timestamp();
  return true;
end;
$$;
revoke all on function public.set_workspace_team_downgrade_retention(text, text, uuid, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.set_workspace_team_downgrade_retention(text, text, uuid, text[])
  to service_role;

-- A verified paid usage cycle is written by billing after the effective
-- subscription change. Scheduled plan changes alone cannot reduce seats.
create function public.reconcile_workspace_team_paid_seats()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  owner_id text;
  capacity integer;
  member_id text;
  action_at timestamptz;
  active_seats bigint;
  preferred_ids text[];
begin
  if new.cycle_kind <> 'paid' or new.subscription_id is null or new.source_payment_id is null
     or new.period_start > statement_timestamp() or new.period_end <= statement_timestamp()
     or not (
       exists (select 1 from public.workspace_team_members
         where brand_id = new.brand_id and status = 'active')
       or exists (select 1 from public.workspace_team_invitations
         where brand_id = new.brand_id and accepted_at is null and revoked_at is null
           and expires_at > statement_timestamp())
     ) then
    return new;
  end if;

  select plan.seat_limit into capacity from public.billing_subscriptions as subscription
  join public.workspace_team_plan_entitlements as plan using (plan_version)
  where subscription.id = new.subscription_id and subscription.brand_id = new.brand_id
    and subscription.paid_until = new.period_end and not subscription.review_required
    and exists (
      select 1 from public.billing_subscription_payments as payment
      where payment.subscription_id = subscription.id and payment.payment_id = new.source_payment_id
        and payment.period_start = new.period_start and payment.period_end = new.period_end
    );
  if not found then return new; end if;

  perform 1 from public.brands where id = new.brand_id and is_active is true for update;
  if not found then return new; end if;
  select owner_user_id into owner_id from public.client_workspace_owners
    where brand_id = new.brand_id for update;
  if not found then return new; end if;

  action_at := clock_timestamp();
  select preference.retained_user_ids into preferred_ids
  from public.workspace_team_downgrade_retention as preference
  join public.billing_mandate_replacements as replacement on replacement.id = preference.replacement_id
  join public.billing_subscription_payments as payment
    on payment.payment_id = new.source_payment_id and payment.subscription_id = replacement.subscription_id
  join public.billing_subscriptions as subscription on subscription.id = replacement.subscription_id
  where preference.brand_id = new.brand_id and preference.owner_user_id = owner_id
    and replacement.subscription_id = new.subscription_id and replacement.scheduled_start_at = new.period_start
    and replacement.provider_subscription_id = payment.provider_subscription_id
    and replacement.plan_version = subscription.plan_version and replacement.downgrade_plan is not null
    and replacement.closed_at is null and replacement.cancel_requested_at is null
  order by preference.updated_at desc, preference.replacement_id
  limit 1;

  for member_id in
    select user_id from public.workspace_team_members
    where brand_id = new.brand_id and status = 'active' and user_id <> owner_id
    order by array_position(preferred_ids, user_id) nulls last, created_at, user_id
    offset (capacity - 1)
  loop
    update public.workspace_team_members set status = 'suspended'
    where brand_id = new.brand_id and user_id = member_id;
    perform public.clear_workspace_team_assignments(new.brand_id, 'system:billing_seat_reconciliation', member_id, action_at);
    insert into public.workspace_team_member_audit
      (brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at)
    values (new.brand_id, 'system:billing_seat_reconciliation', member_id, 'active', 'suspended', action_at);
  end loop;

  select count(*) + 1 into active_seats from public.workspace_team_members
    where brand_id = new.brand_id and status = 'active' and user_id <> owner_id;
  with excess as (
    select id from public.workspace_team_invitations
    where brand_id = new.brand_id and accepted_at is null and revoked_at is null and expires_at > action_at
    order by created_at, id
    offset greatest(capacity - active_seats, 0)
  )
  update public.workspace_team_invitations invitation
  set revoked_at = action_at, revoked_by = 'system:billing_seat_reconciliation'
  from excess where invitation.id = excess.id;
  return new;
end;
$$;

revoke all on function public.reconcile_workspace_team_paid_seats()
  from public, anon, authenticated, service_role;
create trigger workspace_team_paid_seat_reconciliation
  after insert or update of subscription_id, period_start, period_end, cycle_kind, source_payment_id on public.ai_usage_cycles
  for each row execute function public.reconcile_workspace_team_paid_seats();

-- Keep authorization and roster reads in the same database snapshot.
create function public.workspace_team_roster(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'ownerUserId', owners.owner_user_id,
    'paidEntitlements', (
      select jsonb_build_object(
        'planVersion', plan.plan_version,
        'seatLimit', plan.seat_limit,
        'customPermissions', plan.custom_permissions,
        'advancedAnalytics', plan.advanced_analytics
      )
      from public.workspace_team_paid_entitlements(owners.brand_id) as plan
    ),
    'scheduledDowngrade', (
      select jsonb_build_object(
        'replacementId', replacement.id,
        'effectiveAt', replacement.scheduled_start_at,
        'seatLimit', plan.seat_limit,
        'retainedUserIds', coalesce(preference.retained_user_ids, array[]::text[])
      )
      from public.billing_subscriptions as subscription
      join public.billing_mandate_replacements as replacement on replacement.subscription_id = subscription.id
      join public.workspace_team_plan_entitlements as plan on plan.plan_version = replacement.plan_version
      left join public.workspace_team_downgrade_retention as preference
        on preference.replacement_id = replacement.id and preference.owner_user_id = owners.owner_user_id
        and preference.brand_id = owners.brand_id
      where subscription.brand_id = owners.brand_id and replacement.downgrade_plan is not null
        and replacement.downgrade_owner_user_id = owners.owner_user_id
        and replacement.closed_at is null and replacement.cancel_requested_at is null
        and replacement.activated_at is null and replacement.scheduled_start_at = subscription.paid_until
        and replacement.scheduled_start_at > statement_timestamp()
      order by replacement.scheduled_start_at, replacement.id
      limit 1
    ),
    'members', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'userId', members.user_id,
          'role', members.role,
          'status', members.status,
          'createdAt', members.created_at,
          'permissionOverrides', coalesce((
            select jsonb_object_agg(overrides.permission, overrides.allowed)
            from public.workspace_team_permission_overrides as overrides
            where overrides.brand_id = members.brand_id and overrides.user_id = members.user_id
          ), '{}'::jsonb)
        ) order by members.created_at, members.user_id
      )
      from public.workspace_team_members as members
      where members.brand_id = owners.brand_id
        and members.user_id <> owners.owner_user_id
        and members.status in ('active', 'suspended')
    ), '[]'::jsonb)
  )
  from public.client_workspace_owners as owners
  where owners.brand_id = p_brand_id
    and owners.owner_user_id = p_user_id
    and public.workspace_team_role(p_user_id, p_brand_id) = 'owner';
$$;
revoke all on function public.workspace_team_roster(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_roster(text, text) to service_role;



-- Manual replies do not call Groq or reserve wallet funds. After expiry,
-- the last verified paid plan still determines which channels can be used.
create function public.workspace_team_manual_reply_channel_allowed(p_brand_id text, p_channel text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(p_channel in ('whatsapp', 'instagram'), false)
    and exists (select 1 from public.brands where id = p_brand_id and is_active is true)
    and not exists (
      select 1 from public.billing_subscriptions
      where brand_id = p_brand_id and (review_required or subscription_refund_review_required)
    )
    and (
      public.billing_channel_allowed(p_brand_id, p_channel)
      or exists (
        select 1 from public.billing_subscriptions as subscription
        join public.ai_usage_cycles as cycle on cycle.subscription_id = subscription.id
          and cycle.brand_id = subscription.brand_id and cycle.cycle_kind = 'paid'
          and cycle.period_end = subscription.paid_until
        join public.billing_subscription_payments as payment
          on payment.payment_id = cycle.source_payment_id and payment.subscription_id = subscription.id
          and payment.period_end = cycle.period_end
        where subscription.brand_id = p_brand_id and subscription.paid_until <= statement_timestamp()
          and subscription.features ? p_channel
      )
    );
$$;
revoke all on function public.workspace_team_manual_reply_channel_allowed(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_manual_reply_channel_allowed(text, text) to service_role;

-- Platform membership has no implicit relationship to customer access.
-- Provisioning is reserved for verified operator migrations.
create table public.platform_team_members (
  user_id text primary key check (btrim(user_id) <> ''),
  role text not null check (
    role in ('platform_owner', 'cofounder_admin', 'technical_admin', 'operations_manager', 'support_staff')
  ),
  status text not null check (status in ('active', 'suspended', 'removed')),
  verified_by text not null check (btrim(verified_by) <> ''),
  verification_reference text not null check (btrim(verification_reference) <> ''),
  verified_at timestamptz not null
);
alter table public.platform_team_members enable row level security;
revoke all on public.platform_team_members from public, anon, authenticated, service_role;
grant select (user_id, role, status, verified_at) on public.platform_team_members to service_role;

create function public.platform_team_role(p_user_id text)
returns text language sql stable security invoker set search_path = '' as $$
  select role from public.platform_team_members
  where user_id = p_user_id and status = 'active' and verified_at <= statement_timestamp();
$$;
revoke all on function public.platform_team_role(text)
  from public, anon, authenticated, service_role;
grant execute on function public.platform_team_role(text) to service_role;

create table public.platform_team_workspace_scopes (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references public.platform_team_members(user_id) on delete restrict,
  brand_id text not null references public.brands(id) on delete restrict,
  granted_by text not null check (btrim(granted_by) <> ''),
  evidence_reference text not null check (btrim(evidence_reference) <> ''),
  granted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > granted_at),
  check (revoked_at is null or revoked_at >= granted_at)
);
create index platform_team_workspace_scopes_actor_idx
  on public.platform_team_workspace_scopes (user_id, expires_at, brand_id)
  where revoked_at is null;
alter table public.platform_team_workspace_scopes enable row level security;
revoke all on public.platform_team_workspace_scopes from public, anon, authenticated, service_role;

create table public.platform_team_workspace_access_audit (
  id uuid primary key default gen_random_uuid(),
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  actor_role text not null,
  brand_id text not null references public.brands(id) on delete restrict,
  scope_id uuid not null references public.platform_team_workspace_scopes(id) on delete restrict,
  action text not null check (action in ('workspace.directory.read', 'workspace.scope.granted', 'workspace.scope.revoked')),
  accessed_at timestamptz not null
);
alter table public.platform_team_workspace_access_audit enable row level security;
revoke all on public.platform_team_workspace_access_audit from public, anon, authenticated, service_role;

create function public.list_platform_team_workspace_scopes(
  p_user_id text, p_after_brand text default null
)
returns jsonb language sql security definer set search_path = '' as $$
  with access_time as materialized (select clock_timestamp() as checked_at),
  actor as materialized (
    select role from public.platform_team_members where user_id = p_user_id
      and status = 'active' and verified_at <= (select checked_at from access_time)
    for share
  ), scoped as materialized (
    select distinct on (scopes.brand_id)
      scopes.id, scopes.brand_id, brands.brand_name, scopes.expires_at, actor.role
    from actor cross join public.platform_team_workspace_scopes as scopes
    join public.brands as brands on brands.id = scopes.brand_id and brands.is_active is true
    where scopes.user_id = p_user_id and scopes.revoked_at is null
      and scopes.granted_at <= (select checked_at from access_time) and scopes.expires_at > (select checked_at from access_time)
      and (p_after_brand is null or scopes.brand_id > p_after_brand)
    order by scopes.brand_id, scopes.expires_at desc, scopes.id
    limit 50
  ), audit as (
    insert into public.platform_team_workspace_access_audit
      (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
    select p_user_id, role, brand_id, id, 'workspace.directory.read', (select checked_at from access_time)
    from scoped
  )
  select case when exists (select 1 from actor) then coalesce((
    select jsonb_agg(jsonb_build_object(
      'brandId', brand_id, 'name', brand_name, 'expiresAt', expires_at
    ) order by brand_id)
    from scoped
  ), '[]'::jsonb) end;
$$;
revoke all on function public.list_platform_team_workspace_scopes(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_platform_team_workspace_scopes(text, text)
  to service_role;

create function public.grant_platform_team_workspace_scope(
  p_actor text, p_member text, p_brand_id text, p_expires_at timestamptz, p_evidence_reference text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  scope_id uuid;
  action_at timestamptz;
begin
  if p_actor is null or p_member is null or p_actor = p_member
     or p_expires_at is null or p_evidence_reference is null
     or length(btrim(p_evidence_reference)) not between 1 and 200 then
    return null;
  end if;

  perform 1 from public.platform_team_members
    where user_id in (p_actor, p_member) order by user_id for share;
  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp();
  if not found then return null; end if;
  perform 1 from public.platform_team_members
    where user_id = p_member and status = 'active' and verified_at <= statement_timestamp();
  if not found then return null; end if;
  perform 1 from public.brands where id = p_brand_id and is_active is true for update;
  if not found then return null; end if;

  action_at := clock_timestamp();
  if p_expires_at <= action_at or p_expires_at > action_at + interval '30 days' then
    return null;
  end if;

  select id into scope_id from public.platform_team_workspace_scopes
    where user_id = p_member and brand_id = p_brand_id and expires_at = p_expires_at
      and granted_by = p_actor and evidence_reference = btrim(p_evidence_reference)
      and revoked_at is null
    order by id limit 1;
  if found then return scope_id; end if;

  insert into public.platform_team_workspace_scopes
    (user_id, brand_id, granted_by, evidence_reference, granted_at, expires_at)
  values (p_member, p_brand_id, p_actor, btrim(p_evidence_reference), action_at, p_expires_at)
  returning id into scope_id;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, 'platform_owner', p_brand_id, scope_id, 'workspace.scope.granted', action_at);
  return scope_id;
end;
$$;
revoke all on function public.grant_platform_team_workspace_scope(text, text, text, timestamptz, text)
  from public, anon, authenticated, service_role;
grant execute on function public.grant_platform_team_workspace_scope(text, text, text, timestamptz, text)
  to service_role;

create function public.revoke_platform_team_workspace_scope(p_actor text, p_scope_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  action_at timestamptz;
begin
  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp() for share;
  if not found then return false; end if;

  select * into scope from public.platform_team_workspace_scopes where id = p_scope_id for update;
  if not found then return false; end if;
  if scope.revoked_at is not null then return true; end if;
  action_at := clock_timestamp();
  update public.platform_team_workspace_scopes set revoked_at = action_at where id = p_scope_id;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, 'platform_owner', scope.brand_id, p_scope_id, 'workspace.scope.revoked', action_at);
  return true;
end;
$$;
revoke all on function public.revoke_platform_team_workspace_scope(text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.revoke_platform_team_workspace_scope(text, uuid) to service_role;

create table public.platform_team_member_audit (
  id uuid primary key default gen_random_uuid(),
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  member_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  previous_role text not null,
  new_role text not null,
  previous_status text not null,
  new_status text not null,
  occurred_at timestamptz not null
);
alter table public.platform_team_member_audit enable row level security;
revoke all on public.platform_team_member_audit from public, anon, authenticated, service_role;

create function public.list_platform_team_members(p_actor text, p_after_user text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then coalesce((
    select jsonb_agg(jsonb_build_object('userId', member.user_id, 'role', member.role,
      'status', member.status, 'verifiedAt', member.verified_at) order by member.user_id)
    from (
      select user_id, role, status, verified_at from public.platform_team_members
      where p_after_user is null or user_id > p_after_user
      order by user_id limit 50
    ) member
  ), '[]'::jsonb) end;
$$;
revoke all on function public.list_platform_team_members(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_platform_team_members(text, text) to service_role;

create function public.update_platform_team_member(
  p_actor text, p_member text, p_role text, p_status text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  member public.platform_team_members%rowtype;
  next_role text;
  next_status text;
  action_at timestamptz;
begin
  if p_actor is null or p_member is null or p_actor = p_member
     or (p_role is null and p_status is null)
     or (p_role is not null and p_role not in ('cofounder_admin', 'technical_admin', 'operations_manager', 'support_staff'))
     or (p_status is not null and p_status not in ('active', 'suspended', 'removed')) then
    return false;
  end if;

  perform 1 from public.platform_team_members
    where user_id in (p_actor, p_member) order by user_id for update;
  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp();
  if not found then return false; end if;
  select * into member from public.platform_team_members
    where user_id = p_member and role <> 'platform_owner'
      and verified_at <= statement_timestamp();
  if not found then return false; end if;

  next_role := coalesce(p_role, member.role);
  next_status := coalesce(p_status, member.status);
  if next_role = member.role and next_status = member.status then return true; end if;
  if member.status = 'removed' then return false; end if;

  action_at := clock_timestamp();
  update public.platform_team_members set role = next_role, status = next_status
    where user_id = p_member;
  if next_status = 'removed' then
    with revoked as (
      update public.platform_team_workspace_scopes set revoked_at = action_at
      where user_id = p_member and revoked_at is null
      returning id, brand_id
    )
    insert into public.platform_team_workspace_access_audit
      (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
    select p_actor, 'platform_owner', brand_id, id, 'workspace.scope.revoked', action_at from revoked;
  end if;
  insert into public.platform_team_member_audit (
    actor_user_id, member_user_id, previous_role, new_role, previous_status, new_status, occurred_at
  ) values (p_actor, p_member, member.role, next_role, member.status, next_status, action_at);
  return true;
end;
$$;
revoke all on function public.update_platform_team_member(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.update_platform_team_member(text, text, text, text) to service_role;

create table public.platform_team_owner_transfers (
  id uuid primary key default gen_random_uuid(),
  from_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  to_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at = created_at + interval '24 hours'),
  accepted_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text references public.platform_team_members(user_id) on delete restrict,
  check (from_user_id <> to_user_id),
  check (accepted_at is null or cancelled_at is null),
  check ((cancelled_at is null) = (cancelled_by is null))
);
create unique index platform_team_owner_transfers_open_idx
  on public.platform_team_owner_transfers (from_user_id)
  where accepted_at is null and cancelled_at is null;
alter table public.platform_team_owner_transfers enable row level security;
revoke all on public.platform_team_owner_transfers from public, anon, authenticated, service_role;

create function public.request_platform_team_owner_transfer(p_actor text, p_recipient text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  existing public.platform_team_owner_transfers%rowtype;
  action_at timestamptz;
  transfer_id uuid;
begin
  if p_actor = p_recipient or public.platform_team_role(p_actor) is distinct from 'platform_owner' then
    return null;
  end if;

  perform 1 from public.platform_team_members
    where user_id in (p_actor, p_recipient) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner'
     or coalesce(public.platform_team_role(p_recipient), 'platform_owner') = 'platform_owner' then
    return null;
  end if;

  action_at := clock_timestamp();
  select * into existing from public.platform_team_owner_transfers
    where from_user_id = p_actor and accepted_at is null and cancelled_at is null for update;
  if found then
    if existing.expires_at > action_at then
      if existing.to_user_id = p_recipient then return existing.id; end if;
      return null;
    end if;
    update public.platform_team_owner_transfers set cancelled_at = action_at, cancelled_by = p_actor
      where id = existing.id;
  end if;
  insert into public.platform_team_owner_transfers (from_user_id, to_user_id, created_at, expires_at)
    values (p_actor, p_recipient, action_at, action_at + interval '24 hours')
    returning id into transfer_id;
  return transfer_id;
end;
$$;
revoke all on function public.request_platform_team_owner_transfer(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.request_platform_team_owner_transfer(text, text) to service_role;

create function public.accept_platform_team_owner_transfer(p_actor text, p_transfer_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  transfer public.platform_team_owner_transfers%rowtype;
  recipient_role text;
  action_at timestamptz;
begin
  select * into transfer from public.platform_team_owner_transfers
    where id = p_transfer_id and to_user_id = p_actor;
  if not found then return false; end if;

  perform 1 from public.platform_team_members
    where user_id in (transfer.from_user_id, transfer.to_user_id) order by user_id for update;
  select * into transfer from public.platform_team_owner_transfers where id = p_transfer_id for update;
  action_at := clock_timestamp();
  recipient_role := public.platform_team_role(p_actor);
  if transfer.accepted_at is not null then
    return recipient_role is not distinct from 'platform_owner';
  end if;
  if transfer.cancelled_at is not null or transfer.expires_at <= action_at
     or public.platform_team_role(transfer.from_user_id) is distinct from 'platform_owner'
     or recipient_role is null or recipient_role = 'platform_owner' then
    return false;
  end if;

  update public.platform_team_members set role = 'platform_owner' where user_id = transfer.to_user_id;
  update public.platform_team_members set role = 'support_staff' where user_id = transfer.from_user_id;
  update public.platform_team_owner_transfers set accepted_at = action_at where id = transfer.id;
  insert into public.platform_team_member_audit
    (actor_user_id, member_user_id, previous_role, new_role, previous_status, new_status, occurred_at)
  values (p_actor, transfer.to_user_id, recipient_role, 'platform_owner', 'active', 'active', action_at),
         (p_actor, transfer.from_user_id, 'platform_owner', 'support_staff', 'active', 'active', action_at);
  return true;
end;
$$;
revoke all on function public.accept_platform_team_owner_transfer(text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.accept_platform_team_owner_transfer(text, uuid) to service_role;

create function public.cancel_platform_team_owner_transfer(p_actor text, p_transfer_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  transfer public.platform_team_owner_transfers%rowtype;
begin
  select * into transfer from public.platform_team_owner_transfers
    where id = p_transfer_id and p_actor in (from_user_id, to_user_id) for update;
  if not found or transfer.accepted_at is not null or public.platform_team_role(p_actor) is null then
    return false;
  end if;
  if transfer.cancelled_at is null then
    update public.platform_team_owner_transfers set cancelled_at = clock_timestamp(), cancelled_by = p_actor
    where id = p_transfer_id;
  end if;
  return true;
end;
$$;
revoke all on function public.cancel_platform_team_owner_transfer(text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.cancel_platform_team_owner_transfer(text, uuid) to service_role;

create function public.list_platform_team_owner_transfers(p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) is not null then coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', transfer.id,
      'direction', case when transfer.from_user_id = p_actor then 'outgoing' else 'incoming' end,
      'counterpartyUserId', case when transfer.from_user_id = p_actor then transfer.to_user_id else transfer.from_user_id end,
      'expiresAt', transfer.expires_at
    ) order by transfer.created_at desc, transfer.id)
    from (
      select id, from_user_id, to_user_id, created_at, expires_at from public.platform_team_owner_transfers
      where p_actor in (from_user_id, to_user_id)
        and accepted_at is null and cancelled_at is null and expires_at > statement_timestamp()
        and public.platform_team_role(from_user_id) = 'platform_owner'
        and public.platform_team_role(to_user_id) <> 'platform_owner'
      order by created_at desc, id
      limit 50
    ) transfer
  ), '[]'::jsonb) end;
$$;
revoke all on function public.list_platform_team_owner_transfers(text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_platform_team_owner_transfers(text) to service_role;
