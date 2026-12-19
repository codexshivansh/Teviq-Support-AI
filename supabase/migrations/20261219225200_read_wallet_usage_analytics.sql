-- Aggregate the usage events and their funding splits from one MVCC snapshot.
create function public.read_wallet_usage_analytics(
  p_brand text, p_actor text, p_from date, p_to date, p_team_scope boolean
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  report jsonb;
  invalid_usage boolean;
  invalid_funding boolean;
begin
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to) then
    raise exception 'invalid_date_range';
  end if;
  if p_to - p_from not between 0 and 92 then
    raise exception 'invalid_date_range';
  end if;
  if p_team_scope is null or not exists (
    select from public.billing_subscriptions subscription
    where subscription.brand_id = p_brand
      and case when p_team_scope then public.workspace_team_role(p_actor, p_brand) = 'owner'
               else subscription.owner_user_id = p_actor end
  ) then
    return null;
  end if;

  with usage_rows as (
    select event.usage_day, event.channel, event.total_tokens,
      event.status = 'completed' as completed,
      reservation.id is not null as has_reservation,
      reservation.status as reservation_status, reservation.actual_tokens,
      reservation.included_tokens_used as included, reservation.prepaid_tokens_used as prepaid,
      reservation.credit_spent_subpaise as spent,
      num_nulls(reservation.included_tokens_used, reservation.prepaid_tokens_used,
        reservation.credit_spent_subpaise) as missing_split_fields
    from public.ai_usage_events event
    left join public.ai_wallet_reservations reservation
      on reservation.id = event.id and reservation.brand_id = event.brand_id and event.status = 'completed'
    where event.brand_id = p_brand and event.usage_day between p_from and p_to
  ), by_day as (
    select usage_day,
      count(*) filter (where completed) as completed_requests,
      count(*) filter (where not completed) as pending_requests,
      sum(total_tokens) filter (where completed) as tokens,
      sum(total_tokens) filter (where completed and channel = 'widget') as widget_tokens,
      sum(total_tokens) filter (where completed and channel = 'whatsapp') as whatsapp_tokens,
      sum(total_tokens) filter (where completed and channel = 'instagram') as instagram_tokens,
      sum(total_tokens) filter (where completed and channel not in ('widget', 'whatsapp', 'instagram')) as unattributed_tokens,
      sum(included) as included_tokens,
      sum(prepaid) as prepaid_tokens,
      sum(spent) as spent_subpaise,
      sum(total_tokens) filter (where completed and missing_split_fields = 3) as unclassified_tokens,
      bool_or(total_tokens is null or total_tokens < 0) filter (where completed) as invalid_usage,
      bool_or(reservation_status <> 'settled' or actual_tokens is distinct from total_tokens
        or missing_split_fields in (1, 2) or included < 0 or prepaid < 0 or spent < 0
        or included::numeric + prepaid::numeric <> total_tokens)
        filter (where has_reservation) as invalid_funding
    from usage_rows
    group by usage_day
  )
  select coalesce(bool_or(by_day.invalid_usage), false), coalesce(bool_or(by_day.invalid_funding), false),
    jsonb_build_object(
      'from', to_char(p_from, 'YYYY-MM-DD'),
      'to', to_char(p_to, 'YYYY-MM-DD'),
      'totalTokens', coalesce(sum(tokens), 0)::text,
      'completedRequests', coalesce(sum(completed_requests), 0),
      'pendingRequests', coalesce(sum(pending_requests), 0),
      'funding', jsonb_build_object(
        'includedTokens', coalesce(sum(included_tokens), 0)::text,
        'prepaidTokens', coalesce(sum(prepaid_tokens), 0)::text,
        'unclassifiedTokens', coalesce(sum(unclassified_tokens), 0)::text,
        'creditSpentSubpaise', coalesce(sum(spent_subpaise), 0)::text
      ),
      'channels', jsonb_build_object(
        'widget', coalesce(sum(widget_tokens), 0)::text,
        'whatsapp', coalesce(sum(whatsapp_tokens), 0)::text,
        'instagram', coalesce(sum(instagram_tokens), 0)::text,
        'unattributed', coalesce(sum(unattributed_tokens), 0)::text
      ),
      'daily', coalesce(jsonb_agg(jsonb_build_object('day', to_char(usage_day, 'YYYY-MM-DD'),
        'tokens', tokens::text) order by usage_day) filter (where completed_requests > 0), '[]'::jsonb)
    )
  into invalid_usage, invalid_funding, report
  from by_day;

  if invalid_usage then raise exception 'invalid_usage_record'; end if;
  if invalid_funding then raise exception 'inconsistent_funded_usage'; end if;
  return report;
end;
$$;

revoke all on function public.read_wallet_usage_analytics(text,text,date,date,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.read_wallet_usage_analytics(text,text,date,date,boolean) to service_role;
