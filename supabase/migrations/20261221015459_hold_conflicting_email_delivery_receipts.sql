-- Preserve complaint and final-outcome precedence. Equal-priority receipts
-- for the same provider timestamp must agree before reporting delivery.
create or replace function public.wallet_alert_delivery_review(p_brand text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with recent as (
    select a.id, a.kind, a.threshold_percent, a.created_at,
      j.provider_email_id,j.delivery_recipient,j.status,j.accepted_at,j.attempt_count,j.last_error
    from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails j on j.alert_id = a.id
    where j.brand_id = p_brand and a.brand_id = p_brand
    order by a.created_at desc,a.id limit 51
  ), visible as (
    select r.id,r.kind,r.threshold_percent,r.created_at,r.status,r.accepted_at,r.attempt_count,r.last_error,
      e.event_type as delivery_status,e.occurred_at as delivery_at,e.delivery_conflict
    from recent r
    left join lateral (
      select case when count(distinct event_type)=1 then min(event_type) end as event_type,
        case when count(distinct event_type)=1 then max(occurred_at) end as occurred_at,
        count(distinct event_type)>1 as delivery_conflict
      from (
        select event_type,occurred_at from public.ai_wallet_alert_delivery_events
        where provider_email_id = r.provider_email_id and r.status = 'accepted'
          and alert_id is not distinct from (case when r.delivery_recipient is not null then r.id end)
        order by (event_type = 'complained') desc,(event_type <> 'delayed') desc,occurred_at desc
        fetch first 1 row with ties
      ) latest
    ) e on true
    order by r.created_at desc,r.id limit 50
  )
  select jsonb_build_object(
    'alerts', coalesce((select jsonb_agg(
      case when delivery_conflict then to_jsonb(visible) else to_jsonb(visible)-'delivery_conflict' end
      order by created_at desc,id) from visible),'[]'::jsonb),
    'truncated', (select count(*) > 50 from recent)
  );
$$;

create or replace function public.workspace_member_email_delivery_review(p_brand text,p_event uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'eventId', outbox.event_id, 'state', outbox.state, 'attempts',outbox.attempts,
    'deliveryStatus', evidence.event_type, 'deliveryAt', evidence.occurred_at
  ) || case when evidence.delivery_conflict then '{"deliveryConflict":true}'::jsonb else '{}'::jsonb end
  from public.workspace_member_email_outbox outbox
  left join lateral (
    select case when count(distinct event_type)=1 then min(event_type) end as event_type,
      case when count(distinct event_type)=1 then max(occurred_at) end as occurred_at,
      count(distinct event_type)>1 as delivery_conflict
    from (
      select event_type,occurred_at from public.workspace_member_email_delivery_events events
      where events.provider_email_id=outbox.provider_id and outbox.state='accepted'
        and events.outbox_event_id is not distinct from
          (case when outbox.delivery_recipient is not null then outbox.event_id end)
      order by (event_type='complained') desc,(event_type<>'delayed') desc,occurred_at desc
      fetch first 1 row with ties
    ) latest
  ) evidence on true
  where outbox.brand_id=p_brand and outbox.event_id=p_event;
$$;
