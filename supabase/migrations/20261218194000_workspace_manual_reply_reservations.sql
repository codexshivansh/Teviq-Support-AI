create table public.workspace_manual_reply_reservations (
  brand_id text not null references public.brands(id) on delete cascade,
  channel text not null check (channel in ('instagram', 'whatsapp')),
  customer_id text not null,
  request_id uuid not null,
  actor_user_id text not null,
  content_hash text not null check (content_hash ~ '^[a-f0-9]{64}$'),
  state text not null check (state in ('dispatching', 'accepted', 'uncertain')),
  provider_message_id text,
  started_at timestamptz not null,
  finished_at timestamptz,
  primary key (brand_id, request_id),
  check ((state = 'accepted') = (provider_message_id is not null)),
  check ((state = 'dispatching') = (finished_at is null))
);
create unique index workspace_manual_reply_one_dispatch_idx
  on public.workspace_manual_reply_reservations(brand_id, channel, customer_id)
  where state = 'dispatching';

alter table public.workspace_manual_reply_reservations enable row level security;
revoke all on public.workspace_manual_reply_reservations from public, anon, authenticated, service_role;

create function public.claim_workspace_manual_reply(
  p_brand text, p_channel text, p_customer text, p_request uuid, p_actor text, p_content_hash text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  reservation public.workspace_manual_reply_reservations%rowtype;
  action_at timestamptz;
begin
  if p_channel is null or p_channel not in ('instagram', 'whatsapp')
     or p_request is null or coalesce(length(btrim(p_customer)), 0) not between 1 and 200
     or coalesce(p_content_hash, '') !~ '^[a-f0-9]{64}$' then return null; end if;

  perform 1 from public.brands where id = p_brand for update;
  actor_role := public.workspace_team_role(p_actor, p_brand);
  if actor_role is null or (actor_role not in ('owner', 'admin', 'manager')
    and not public.workspace_team_agent_assigned(p_brand, p_channel, p_customer, p_actor)) then
    return null;
  end if;

  action_at := clock_timestamp();
  update public.workspace_manual_reply_reservations
  set state = 'uncertain', finished_at = action_at
  where brand_id = p_brand and channel = p_channel and customer_id = p_customer
    and state = 'dispatching' and started_at <= action_at - interval '2 minutes';

  select * into reservation from public.workspace_manual_reply_reservations
  where brand_id = p_brand and request_id = p_request;
  if found then
    if (reservation.channel, reservation.customer_id, reservation.actor_user_id, reservation.content_hash)
       is distinct from (p_channel, p_customer, p_actor, p_content_hash) then
      return jsonb_build_object('status', 'request_conflict');
    end if;
    return jsonb_build_object('status', reservation.state, 'messageId', reservation.provider_message_id);
  end if;

  if exists (select 1 from public.workspace_manual_reply_reservations
    where brand_id = p_brand and channel = p_channel and customer_id = p_customer and state = 'dispatching') then
    return jsonb_build_object('status', 'conversation_busy');
  end if;

  if public.set_workspace_team_conversation_handoff(p_brand, p_channel, p_customer, p_actor, true, true) is null then
    return null;
  end if;

  insert into public.workspace_manual_reply_reservations
    (brand_id, channel, customer_id, request_id, actor_user_id, content_hash, state, started_at)
  values (p_brand, p_channel, p_customer, p_request, p_actor, p_content_hash, 'dispatching', action_at);
  return jsonb_build_object('status', 'claimed');
end;
$$;

create function public.finish_workspace_manual_reply(
  p_brand text, p_request uuid, p_actor text, p_message_id text, p_text text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  reservation public.workspace_manual_reply_reservations%rowtype;
begin
  if p_message_id is not null and (
    length(btrim(p_message_id)) not between 1 and 250
    or coalesce(length(btrim(p_text)), 0) not between 1 and 4096
  ) then return false; end if;

  select * into reservation from public.workspace_manual_reply_reservations
  where brand_id = p_brand and request_id = p_request and actor_user_id = p_actor for update;
  if not found then return false; end if;
  if reservation.state = 'accepted' then
    return reservation.provider_message_id is not distinct from p_message_id;
  end if;

  if p_message_id is not null then
    insert into public.chat_logs
      (brand_id, customer_id, channel, message, reply, detected_intent, source, knowledge_confidence,
       knowledge_citations, provider_message_id, actor_user_id)
    values
      (reservation.brand_id, reservation.customer_id, reservation.channel, '', p_text, 'human_reply',
       'human_agent', 0, '[]'::jsonb, p_message_id, reservation.actor_user_id);
  end if;

  update public.workspace_manual_reply_reservations
  set state = case when p_message_id is null then 'uncertain' else 'accepted' end,
    provider_message_id = p_message_id, finished_at = clock_timestamp()
  where brand_id = p_brand and request_id = p_request;
  return true;
end;
$$;

revoke all on function public.claim_workspace_manual_reply(text, text, text, uuid, text, text),
  public.finish_workspace_manual_reply(text, uuid, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_manual_reply(text, text, text, uuid, text, text),
  public.finish_workspace_manual_reply(text, uuid, text, text, text)
  to service_role;
