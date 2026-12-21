-- Add a bounded daily channel history to both existing scoped credit reports.
-- Preserve the period-wide session counts and return aggregate data only.
create or replace function public.build_reconciled_credit_usage(p_brand text,p_from date,p_to date)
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
  ), spend_by_day as (
    select day,channel collate pg_catalog."C" as channel,sum(units) as units
    from requests where status='settled' group by day,channel collate pg_catalog."C"
  ), by_day as (
    select day,sum(units) as units from spend_by_day group by day
  ), usage_by_message as (
    select chat_operation_id,channel,sum(units) as units
    from requests where status='settled' and units>0 and chat_origin='customer'
    group by chat_operation_id,channel
  ), activity as (
    select l.id,l.customer_id collate pg_catalog."C" as customer_id,
      l.channel collate pg_catalog."C" as channel,l.created_at,l.source,l.reply is not null as has_reply,
      lag(l.created_at) over (partition by l.channel collate pg_catalog."C",
        l.customer_id collate pg_catalog."C" order by l.created_at,l.id) as prior_activity
    from public.chat_logs l
    where l.brand_id=p_brand and l.customer_id is not null and l.customer_id<>'guest'
      and left(l.customer_id,11)<>'playground_' and l.channel in ('widget','whatsapp','instagram')
      and l.created_at>=starts_at-interval '30 minutes' and l.created_at<ends_at
  ), sessions as (
    select a.*,sum(case when a.prior_activity is null or a.created_at-a.prior_activity>interval '30 minutes'
      then 1 else 0 end) over (partition by a.channel,a.customer_id order by a.created_at,a.id) as session_no
    from activity a
  ), messages as (
    select (s.created_at at time zone 'Asia/Kolkata')::date as day,s.channel,s.customer_id,s.session_no,
      s.source='groq' and s.has_reply and u.units>0 as ai_reply,
      s.source='human_agent' and s.has_reply as manual_reply,u.units
    from sessions s
    left join usage_by_message u on u.chat_operation_id=s.id and u.channel=s.channel
    -- Keep inbound rows in the windows above so they can bridge two replies.
    where s.created_at>=starts_at and s.has_reply and s.source in ('groq','human_agent')
  ), session_counts as (
    select day,channel,
      count(*) filter (where ai_reply) as ai_replies,count(*) filter (where manual_reply) as manual_replies,
      coalesce(sum(units) filter (where ai_reply),0) as attributed_units
    from messages
    group by channel,customer_id,session_no,rollup(day)
  ), counts as (
    select count(*) filter (where ai_replies>0) as ai_conversations,
      count(*) filter (where manual_replies>0) as human_conversations,
      coalesce(sum(ai_replies),0) as ai_replies,coalesce(sum(manual_replies),0) as manual_replies,
      coalesce(sum(attributed_units),0) as attributed_units
    from session_counts where day is null
  ), counts_by_day as (
    select day,channel,count(*) filter (where ai_replies>0) as ai_conversations,
      count(*) filter (where manual_replies>0) as human_conversations,
      sum(ai_replies) as ai_replies,sum(manual_replies) as manual_replies
    from session_counts where day is not null and ai_replies+manual_replies>0 group by day,channel
  ), channel_history as (
    select day, channel, coalesce(s.units,0) as units,
      coalesce(c.ai_conversations,0) as ai_conversations,coalesce(c.human_conversations,0) as human_conversations,
      coalesce(c.ai_replies,0) as ai_replies,coalesce(c.manual_replies,0) as manual_replies
    from spend_by_day s
    full join counts_by_day c using (day,channel)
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
        'credits',public.format_usage_credits(units)) order by day) from by_day),'[]'::jsonb),
      'dailyChannels',coalesce((select jsonb_agg(jsonb_build_object(
        'day',to_char(day,'YYYY-MM-DD'),'channel',case channel when 'widget' then 'website' else channel end,
        'credits',public.format_usage_credits(units),'aiConversations',ai_conversations,
        'humanConversations',human_conversations,'aiReplies',ai_replies,'humanReplies',manual_replies)
        order by day,channel) from channel_history),'[]'::jsonb)
    )
  into consistent,report from totals t cross join counts c;
  if not consistent then raise exception 'inconsistent_credit_usage'; end if;
  return report;
end;
$$;

create or replace function public.read_shared_workspace_credit_usage(p_brand text,p_actor text,p_from date,p_to date)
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
    'channels',usage_report->'channels','conversations',usage_report->'conversations','daily',usage_report->'daily',
    'dailyChannels',usage_report->'dailyChannels'
  );
end;
$$;
