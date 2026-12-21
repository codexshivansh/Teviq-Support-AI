-- Keep financial and Analytics reads on the same aggregate calculation.
create function public.build_reconciled_credit_usage(p_brand text,p_from date,p_to date)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  report jsonb;
  consistent boolean;
  starts_at timestamptz;
  ends_at timestamptz;
begin
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
    or p_to-p_from not between 0 and 92 then raise exception 'invalid_date_range'; end if;
  if not exists (select from public.billing_subscriptions
    where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then return null; end if;
  starts_at := p_from::timestamp at time zone 'Asia/Kolkata';
  ends_at := (p_to+1)::timestamp at time zone 'Asia/Kolkata';

  with requests as (
    select (r.created_at at time zone 'Asia/Kolkata')::date as day,r.channel,r.status,r.actual_tokens as units,
      r.included_tokens_used as included,r.prepaid_tokens_used as purchased,r.chat_origin,r.chat_operation_id,
      case when r.status='settled' then e.status='completed' and r.actual_tokens=e.total_tokens
          and r.included_tokens_used+r.prepaid_tokens_used=r.actual_tokens
        else e.status=r.status end as matches
    from public.ai_wallet_reservations r
    left join public.ai_usage_events e on e.id=r.id and e.brand_id=r.brand_id and e.channel=r.channel
    where r.brand_id=p_brand and r.purchased_units_reserved is not null
      and r.created_at>=starts_at and r.created_at<ends_at
  ), by_day as (
    select day,coalesce(sum(units) filter (where status='settled'),0) as units,
      count(*) filter (where status='settled') as completed
    from requests group by day
  ), usage_by_message as (
    select chat_operation_id,channel,sum(units) as units
    from requests where status='settled' and units>0 and chat_origin='customer'
    group by chat_operation_id,channel
  ), activity as (
    select l.id,l.customer_id,l.channel,l.created_at,l.source,l.reply is not null as has_reply,
      lag(l.created_at) over (partition by l.channel,l.customer_id order by l.created_at,l.id) as prior_activity
    from public.chat_logs l
    where l.brand_id=p_brand and l.customer_id is not null and l.customer_id<>'guest'
      and left(l.customer_id,11)<>'playground_' and l.channel in ('widget','whatsapp','instagram')
      and l.created_at>=starts_at-interval '30 minutes' and l.created_at<ends_at
  ), sessions as (
    select a.*,sum(case when a.prior_activity is null or a.created_at-a.prior_activity>interval '30 minutes'
      then 1 else 0 end) over (partition by a.channel,a.customer_id order by a.created_at,a.id) as session_no
    from activity a
  ), messages as (
    select s.channel,s.customer_id,s.session_no,
      s.source='groq' and s.has_reply and u.units>0 as ai_reply,
      s.source='human_agent' and s.has_reply as manual_reply,u.units
    from sessions s
    left join usage_by_message u on u.chat_operation_id=s.id and u.channel=s.channel
    where s.created_at>=starts_at
  ), counts as (
    select count(distinct (channel,customer_id,session_no)) filter (where ai_reply) as ai_conversations,
      count(distinct (channel,customer_id,session_no)) filter (where manual_reply) as human_conversations,
      count(*) filter (where ai_reply) as ai_replies,count(*) filter (where manual_reply) as manual_replies,
      coalesce(sum(units) filter (where ai_reply),0) as attributed_units
    from messages
  ), totals as (
    select coalesce(bool_and(coalesce(matches,false)),true) as consistent,
      coalesce(sum(units) filter (where status='settled'),0) as units,
      coalesce(sum(included) filter (where status='settled'),0) as included,
      coalesce(sum(purchased) filter (where status='settled'),0) as purchased,
      coalesce(sum(units) filter (where status='settled' and chat_origin='playground'),0) as playground,
      count(*) filter (where status='settled') as completed,
      count(*) filter (where status in ('reserved','unknown')) as pending,
      coalesce(sum(units) filter (where status='settled' and channel='widget'),0) as website,
      coalesce(sum(units) filter (where status='settled' and channel='whatsapp'),0) as whatsapp,
      coalesce(sum(units) filter (where status='settled' and channel='instagram'),0) as instagram
    from requests
  )
  select t.consistent,
    jsonb_build_object(
      'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
      'consumedCredits',public.format_usage_credits(t.units),
      'includedCredits',public.format_usage_credits(t.included),
      'purchasedCredits',public.format_usage_credits(t.purchased),
      'completedRequests',t.completed,'pendingRequests',t.pending,
      'channels',jsonb_build_object(
        'website',public.format_usage_credits(t.website),'whatsapp',public.format_usage_credits(t.whatsapp),
        'instagram',public.format_usage_credits(t.instagram)),
      'conversations',jsonb_build_object(
        'ai',c.ai_conversations,'human',c.human_conversations,'aiReplies',c.ai_replies,'humanReplies',c.manual_replies,
        'matchedCredits',public.format_usage_credits(c.attributed_units),
        'playgroundCredits',public.format_usage_credits(t.playground),
        'otherCredits',public.format_usage_credits(t.units-t.playground-c.attributed_units),
        'averageCredits',case when c.ai_conversations>=10 and 5*c.attributed_units>=4*(t.units-t.playground)
          then public.format_usage_credits(ceil(c.attributed_units/c.ai_conversations)) end
      ),
      'daily',coalesce((select jsonb_agg(jsonb_build_object('day',to_char(day,'YYYY-MM-DD'),
        'credits',public.format_usage_credits(units)) order by day) from by_day where completed>0),'[]'::jsonb)
    )
  into consistent,report from totals t cross join counts c;
  if not consistent then raise exception 'inconsistent_credit_usage'; end if;
  return report;
end;
$$;

revoke all on function public.build_reconciled_credit_usage(text,date,date)
  from public,anon,authenticated,service_role;

create or replace function public.read_customer_credit_usage(p_brand text,p_actor text,p_from date,p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
    or p_to-p_from not between 0 and 92 then raise exception 'invalid_date_range'; end if;
  if public.workspace_team_role(p_actor,p_brand) is distinct from 'owner' then return null; end if;
  return public.build_reconciled_credit_usage(p_brand,p_from,p_to);
end;
$$;

create function public.read_shared_workspace_credit_usage(p_brand text,p_actor text,p_from date,p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  usage_report jsonb;
begin
  if public.workspace_team_read_allowed(p_brand,p_actor,'analytics.read') is distinct from true then return null; end if;
  usage_report := public.build_reconciled_credit_usage(p_brand,p_from,p_to);
  if usage_report is null then return null; end if;
  return jsonb_build_object(
    'from',usage_report->'from','to',usage_report->'to',
    'consumedCredits',usage_report->'consumedCredits',
    'completedRequests',usage_report->'completedRequests','pendingRequests',usage_report->'pendingRequests',
    'channels',usage_report->'channels','conversations',usage_report->'conversations','daily',usage_report->'daily'
  );
end;
$$;

revoke all on function public.read_shared_workspace_credit_usage(text,text,date,date)
  from public,anon,authenticated,service_role;
grant execute on function public.read_shared_workspace_credit_usage(text,text,date,date) to service_role;
