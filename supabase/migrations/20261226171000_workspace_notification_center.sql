create table teviq_billing_private.workspace_notifications (
  id bigint generated always as identity primary key,
  brand_id text not null references public.brands(id) on delete cascade,
  kind text not null check (kind in (
    'trial_activated', 'trial_expired', 'trial_low_balance', 'trial_credits_carried',
    'payment_succeeded', 'payment_failed', 'credit_recharged',
    'workspace_access_changed', 'whatsapp_connected', 'whatsapp_disconnected',
    'instagram_connected', 'instagram_disconnected'
  )),
  source_key text not null check (length(source_key) between 1 and 512),
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  credit_tokens bigint check (credit_tokens between 0 and 9007199254740991),
  total_tokens bigint check (total_tokens between 0 and 9007199254740991),
  check ((kind = 'trial_credits_carried') = (total_tokens is not null)),
  check (kind <> 'trial_credits_carried' or (credit_tokens is not null and credit_tokens > 0 and total_tokens > credit_tokens)),
  check (kind <> 'trial_low_balance' or credit_tokens is not null),
  unique (brand_id, kind, source_key)
);

create index workspace_notifications_history
  on teviq_billing_private.workspace_notifications (brand_id, occurred_at desc, id desc);

create table teviq_billing_private.workspace_notification_reads (
  notification_id bigint not null references teviq_billing_private.workspace_notifications(id) on delete cascade,
  actor_id text not null,
  primary key (notification_id, actor_id)
);
alter table teviq_billing_private.workspace_notifications enable row level security;
alter table teviq_billing_private.workspace_notification_reads enable row level security;
revoke all on teviq_billing_private.workspace_notifications, teviq_billing_private.workspace_notification_reads
  from public, anon, authenticated, service_role;

-- Writers are trusted state transitions, never a customer-supplied event or message.
create function teviq_billing_private.emit_workspace_notification(
  p_brand text, p_kind text, p_key text, p_at timestamptz,
  p_credit_tokens bigint default null, p_total_tokens bigint default null
) returns void language sql set search_path = '' as $$
  insert into teviq_billing_private.workspace_notifications
    (brand_id, kind, source_key, occurred_at, credit_tokens, total_tokens)
  values (p_brand, p_kind, p_key, p_at, p_credit_tokens, p_total_tokens)
  on conflict (brand_id, kind, source_key) do nothing;
$$;

create function public.read_workspace_notification_center(p_brand text, p_actor text, p_before bigint default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  anchor_at timestamptz;
begin
  if public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then return null; end if;
  if p_before is not null then
    select occurred_at into anchor_at from teviq_billing_private.workspace_notifications
      where brand_id = p_brand and id = p_before and occurred_at <= statement_timestamp();
    if not found then return null; end if;
  end if;

  return (
    with page as (
      select n.id, n.kind, n.occurred_at, n.credit_tokens, n.total_tokens,
        exists (select from teviq_billing_private.workspace_notification_reads r
          where r.notification_id = n.id and r.actor_id = p_actor) as was_read
      from teviq_billing_private.workspace_notifications n
      where n.brand_id = p_brand and n.occurred_at <= statement_timestamp() and (p_before is null or (n.occurred_at, n.id) < (anchor_at, p_before))
      order by n.occurred_at desc, n.id desc
      limit 21
    ), visible as (
      select * from page order by occurred_at desc, id desc limit 20
    )
    select jsonb_build_object(
      'events', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id::text, 'kind', kind, 'at', occurred_at, 'read', was_read,
        'creditTokens', credit_tokens, 'totalTokens', total_tokens
      ) order by occurred_at desc, id desc) from visible), '[]'::jsonb),
      'unread', (select count(*) from teviq_billing_private.workspace_notifications n
        where n.brand_id = p_brand and n.occurred_at <= statement_timestamp() and not exists (
          select from teviq_billing_private.workspace_notification_reads r
          where r.notification_id = n.id and r.actor_id = p_actor)),
      'next', case when (select count(*) from page) = 21
        then (select id::text from visible order by occurred_at, id limit 1) end
    )
  );
end;
$$;

create function public.set_workspace_notification_read(
  p_brand text, p_actor text, p_id bigint, p_read boolean
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.brands where id = p_brand and is_active for no key update;
  if not found or public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then return false; end if;
  if p_read is null or (p_id is null and not p_read) then return false; end if;
  if p_id is not null and not exists (
    select from teviq_billing_private.workspace_notifications where brand_id = p_brand and id = p_id and occurred_at <= statement_timestamp()
  ) then return false; end if;

  if p_read then
    insert into teviq_billing_private.workspace_notification_reads (notification_id, actor_id)
      select id, p_actor from teviq_billing_private.workspace_notifications
      where brand_id = p_brand and occurred_at <= statement_timestamp() and (p_id is null or id = p_id)
    on conflict do nothing;
  else
    delete from teviq_billing_private.workspace_notification_reads
      where notification_id = p_id and actor_id = p_actor;
  end if;
  return true;
end;
$$;

create function teviq_billing_private.notify_regional_payment_state()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  workspace_id text;
  credited_tokens bigint;
begin
  if tg_table_name = 'regional_paid_cycles' then
    select brand_id into strict workspace_id from teviq_billing_private.regional_paid_mandates
      where provider_subscription_id = new.provider_subscription_id;
    perform teviq_billing_private.emit_workspace_notification(
      workspace_id, 'payment_succeeded', 'regional:' || new.payment_id, new.provider_paid_at);
  elsif tg_table_name = 'regional_prepaid_credits' then
    select brand_id, credit_tokens into strict workspace_id, credited_tokens
      from teviq_billing_private.regional_prepaid_orders where id = new.order_id;
    perform teviq_billing_private.emit_workspace_notification(
      workspace_id, 'credit_recharged', 'regional:' || new.order_id::text, new.posted_at, credited_tokens);
  elsif new.failed_invoice_id is not null then
    select mandate.brand_id into strict workspace_id
      from teviq_billing_private.regional_paid_cycles cycle
      join teviq_billing_private.regional_paid_mandates mandate using (provider_subscription_id)
      where cycle.payment_id = new.paid_payment_id;
    perform teviq_billing_private.emit_workspace_notification(
      workspace_id, 'payment_failed', 'regional:' || new.failed_invoice_id, new.provider_observed_at);
  end if;
  return null;
end;
$$;

create trigger regional_paid_cycle_notification after insert on teviq_billing_private.regional_paid_cycles
  for each row execute function teviq_billing_private.notify_regional_payment_state();
create trigger regional_recharge_notification after insert on teviq_billing_private.regional_prepaid_credits
  for each row execute function teviq_billing_private.notify_regional_payment_state();
create trigger regional_payment_failure_notification after insert on teviq_billing_private.regional_renewal_observations
  for each row execute function teviq_billing_private.notify_regional_payment_state();

create function teviq_billing_private.notify_legacy_credit_event()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform teviq_billing_private.emit_workspace_notification(new.brand_id,
    case new.kind when 'credit_subscription_payment_failed' then 'payment_failed'
      when 'credit_recharge_paid' then 'credit_recharged' else 'payment_succeeded' end,
    'legacy:' || new.id::text, new.created_at);
  return null;
end;
$$;

create trigger legacy_credit_event_notification after insert on public.ai_wallet_usage_alerts
  for each row when (new.kind in ('credit_subscription_paid', 'credit_renewal_paid',
    'credit_subscription_payment_failed', 'credit_recharge_paid'))
  execute function teviq_billing_private.notify_legacy_credit_event();

create function teviq_billing_private.notify_workspace_access_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform teviq_billing_private.emit_workspace_notification(
    new.brand_id, 'workspace_access_changed', new.id::text, new.occurred_at);
  return null;
end;
$$;

create trigger workspace_access_change_notification after insert on public.workspace_team_member_audit
  for each row execute function teviq_billing_private.notify_workspace_access_change();

create function teviq_billing_private.notify_channel_connection_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  channel text;
  connected boolean;
  previously_connected boolean;
  connection_key text;
begin
  if tg_table_name = 'whatsapp_connections' then
    channel := 'whatsapp';
    connected := new.is_active;
    connection_key := new.phone_number_id;
    previously_connected := tg_op = 'UPDATE' and old.is_active;
  else
    channel := 'instagram';
    connected := new.status = 'active';
    connection_key := new.instagram_user_id;
    previously_connected := tg_op = 'UPDATE' and old.status = 'active';
  end if;
  if connected is distinct from previously_connected then
    perform teviq_billing_private.emit_workspace_notification(
      new.brand_id, channel || case when connected then '_connected' else '_disconnected' end,
      connection_key || ':' || extract(epoch from new.updated_at)::text, new.updated_at);
  end if;
  return null;
end;
$$;

create trigger whatsapp_connection_notification after insert or update on public.whatsapp_connections
  for each row execute function teviq_billing_private.notify_channel_connection_change();
create trigger instagram_connection_notification after insert or update on public.instagram_connections
  for each row execute function teviq_billing_private.notify_channel_connection_change();

revoke all on function teviq_billing_private.emit_workspace_notification(text,text,text,timestamptz,bigint,bigint),
  teviq_billing_private.notify_regional_payment_state(), teviq_billing_private.notify_legacy_credit_event(),
  teviq_billing_private.notify_workspace_access_change(), teviq_billing_private.notify_channel_connection_change(),
  public.read_workspace_notification_center(text,text,bigint), public.set_workspace_notification_read(text,text,bigint,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.read_workspace_notification_center(text,text,bigint),
  public.set_workspace_notification_read(text,text,bigint,boolean) to service_role;
