-- The current provider connection must match the account that received the reviewed message.
create function public.claim_workspace_delivery_review_reply(
  p_brand text, p_channel text, p_customer text, p_actor text,
  p_request uuid, p_content_hash text, p_event bigint, p_account text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  existing public.workspace_manual_reply_reservations%rowtype;
  claimed jsonb;
begin
  perform 1 from public.brands where id = p_brand for update;
  actor_role := public.workspace_team_role(p_actor, p_brand);
  if actor_role is null or actor_role not in ('owner', 'admin', 'manager') then
    return null;
  end if;

  perform 1 from public.channel_message_inbox
    where id = p_event and brand_id = p_brand and channel = p_channel
      and customer_id = p_customer and account_id = p_account and status = 'needs_review'
    for update;
  if not found then
    return jsonb_build_object('status', 'review_state_changed');
  end if;

  select * into existing from public.workspace_manual_reply_reservations
    where brand_id = p_brand and request_id = p_request;
  if found and existing.review_event_id is distinct from p_event then
    return jsonb_build_object('status', 'request_conflict');
  end if;

  select * into existing from public.workspace_manual_reply_reservations where review_event_id = p_event;
  if found then
    if existing.actor_user_id is distinct from p_actor or existing.content_hash is distinct from p_content_hash then
      return jsonb_build_object('status', 'review_reply_already_attempted');
    end if;
    return public.claim_workspace_manual_reply(
      p_brand, p_channel, p_customer, existing.request_id, p_actor, p_content_hash
    );
  end if;

  claimed := public.claim_workspace_manual_reply(p_brand, p_channel, p_customer, p_request, p_actor, p_content_hash);
  if claimed->>'status' = 'claimed' then
    update public.workspace_manual_reply_reservations
      set review_event_id = p_event where brand_id = p_brand and request_id = p_request;
  end if;
  return claimed;
end;
$$;

revoke all on function public.claim_workspace_delivery_review_reply(text, text, text, text, uuid, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_delivery_review_reply(text, text, text, text, uuid, text, bigint, text)
  to service_role;

drop function public.claim_workspace_delivery_review_reply(text, text, text, text, uuid, text, bigint);
