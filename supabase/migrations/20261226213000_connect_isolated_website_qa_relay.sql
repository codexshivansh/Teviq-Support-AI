-- Service-only adapters for the approved isolated QA issuer. The HTTP relay
-- independently verifies its server credential and exact deployment scope.
create function public.claim_isolated_website_qa_operation(
  p_brand text,p_session bytea,p_issuer text,p_installation uuid,p_revision integer,p_origin text,
  p_event uuid,p_issuer_expires timestamptz,p_customer text,p_expires timestamptz,p_fingerprint text,p_proof bytea
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  outcome jsonb;
  observed_at timestamptz := clock_timestamp();
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_brand is null or p_brand !~ '^teviq-billing-qa-[a-z0-9]{12}$'
    or p_issuer is distinct from 'teviq-website-qa-issuer'
    or p_origin is distinct from 'https://teviq-in-git-staging-teviq-ai.vercel.app'
    or p_event is null or not coalesce(isfinite(p_issuer_expires),false)
    or p_issuer_expires<=observed_at or p_issuer_expires>observed_at+interval '90 seconds'
    or octet_length(p_proof) is distinct from 32
  then return jsonb_build_object('state','unavailable'); end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or teviq_billing_private.lock_regional_website_installation(
    p_brand,p_installation,p_revision,p_origin) is distinct from p_issuer
  then return jsonb_build_object('state','unavailable'); end if;

  -- Existing operations recover read-only. A mismatched retry never creates
  -- new bootstrap evidence, and legacy operations never become v3.
  outcome := teviq_billing_private.bind_regional_website_widget_operation(
    p_brand,p_installation,p_revision,p_origin,3,p_session,p_customer,p_expires,p_event,p_fingerprint,null
  );
  if outcome->>'state' is distinct from 'unavailable' then return outcome; end if;

  begin
    if teviq_billing_private.record_verified_regional_website_bootstrap(
      p_brand,p_installation,p_revision,p_origin,p_issuer,p_event,p_issuer_expires,p_session,p_proof
    ) is distinct from 'recorded' then return jsonb_build_object('state','unavailable'); end if;
    outcome := teviq_billing_private.bind_regional_website_widget_operation(
      p_brand,p_installation,p_revision,p_origin,3,p_session,p_customer,p_expires,p_event,p_fingerprint,p_proof
    );
    if outcome->>'state' is distinct from 'started' then
      raise exception using errcode='WQA01',message='website_qa_binding_unavailable';
    end if;
    return outcome;
  exception when sqlstate 'WQA01' then
    return jsonb_build_object('state','unavailable');
  end;
end;
$$;

-- Check identity without an expiry condition for receipt settlement. A
-- provider response can arrive after loss of access and must still reconcile.
create function teviq_billing_private.matches_isolated_website_qa_operation(
  p_brand text,p_operation uuid,p_session bytea
) returns boolean language sql stable set search_path='' as $$
  select exists (
    select from teviq_billing_private.regional_website_widget_operations bound
    join teviq_billing_private.widget_chat_operations operation on operation.id=bound.operation_id
    join teviq_billing_private.regional_website_installations installation on installation.id=bound.installation_id
    join teviq_billing_private.regional_website_installation_revisions revision
      on (revision.installation_id,revision.revision)=(bound.installation_id,bound.installation_revision)
    where bound.operation_id=p_operation and bound.session_fingerprint=p_session and operation.brand_id=p_brand
      and installation.brand_id=p_brand and p_brand ~ '^teviq-billing-qa-[a-z0-9]{12}$'
      and operation.regional_session_version=3 and revision.issuer_id='teviq-website-qa-issuer'
      and revision.approved_origin='https://teviq-in-git-staging-teviq-ai.vercel.app'
  )
$$;

create function public.begin_isolated_website_qa_call(
  p_brand text,p_session bytea,p_operation uuid,p_model text,p_reserved integer,p_global_max integer
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if p_model is distinct from 'openai/gpt-oss-20b'
    or not coalesce(p_reserved between 1 and 5000,false) or not coalesce(p_global_max between 1 and 100000,false)
    or not teviq_billing_private.matches_isolated_website_qa_operation(p_brand,p_operation,p_session)
  then return jsonb_build_object('status','routing_unavailable'); end if;
  return teviq_billing_private.begin_regional_website_funded_call(
    p_brand,p_operation,p_session,p_model,p_reserved,p_global_max);
end;
$$;

create function public.finish_isolated_website_qa_call(
  p_brand text,p_session bytea,p_operation uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  -- The private settlement verifies worker, dispatch, brand and receipt
  -- independently. Do not lose the late accounting path after support erasure.
  if p_brand is null or p_brand !~ '^teviq-billing-qa-[a-z0-9]{12}$'
    or p_model is distinct from 'openai/gpt-oss-20b' or octet_length(p_session) is distinct from 32
  then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;
  return teviq_billing_private.finalize_regional_website_groq_reply(
    p_brand,p_operation,p_session,p_dispatch,p_request,p_completion_id,
    p_http_status,p_prompt,p_completion,p_total,p_model,p_cached,
    case when teviq_billing_private.matches_isolated_website_qa_operation(p_brand,p_operation,p_session)
      then p_reply end
  );
end;
$$;

create function public.publish_isolated_website_qa_reply(
  p_brand text,p_session bytea,p_operation uuid,p_dispatch uuid,p_reply text
) returns text language sql volatile security definer set search_path='' as $$
  select case when teviq_billing_private.matches_isolated_website_qa_operation(p_brand,p_operation,p_session)
    then teviq_billing_private.publish_regional_website_reply(p_brand,p_operation,p_session,p_dispatch,p_reply)
    else 'publication_unavailable' end
$$;

create function public.read_isolated_website_qa_reply(p_brand text,p_session bytea,p_operation uuid)
returns jsonb language sql volatile security definer set search_path='' as $$
  select case when teviq_billing_private.matches_isolated_website_qa_operation(p_brand,p_operation,p_session)
    then teviq_billing_private.read_regional_website_cached_reply(p_brand,p_operation,p_session)
    else jsonb_build_object('state','unavailable') end
$$;

-- Attribute only exact completed Website replies that were published under
-- the reviewed issuer. Count the same 30-minute conversation windows used
-- by the existing paid report. No underlying token count or cost is returned.
create function public.read_isolated_website_qa_usage(
  p_brand text,p_actor text,p_from date,p_to date
) returns jsonb language sql stable security definer set search_path='' as $$
  with access as materialized (
    select p_brand ~ '^teviq-billing-qa-[a-z0-9]{12}$'
      and p_from is not null and p_to is not null and isfinite(p_from) and isfinite(p_to)
      and p_to-p_from between 0 and 92
      and public.workspace_team_read_allowed(p_brand,p_actor,'analytics.read') as allowed
  ), report_window as (
    select p_from::timestamp at time zone 'Asia/Kolkata' as starts_at,
      (p_to+1)::timestamp at time zone 'Asia/Kolkata' as ends_at
    from access where allowed
  ), exact_replies as (
    select e.id,e.total_tokens,e.created_at as usage_at,log.customer_id collate pg_catalog."C" as customer,log.created_at,
      lag(log.created_at) over (partition by log.customer_id collate pg_catalog."C" order by log.created_at,log.id) as prior
    from report_window w
    join public.ai_usage_events e on e.brand_id=p_brand and e.channel='widget' and e.status='completed'
      and e.created_at>=w.starts_at-interval '30 minutes' and e.created_at<w.ends_at
    join public.chat_logs log on log.id=e.id and log.brand_id=p_brand and log.channel='widget' and log.source='groq'
    join teviq_billing_private.widget_chat_operations operation on operation.id=e.id and operation.brand_id=p_brand
      and operation.customer_id=log.customer_id and operation.response_status=200
      and operation.response->>'reply'=log.reply
    join teviq_billing_private.regional_website_widget_operations bound on bound.operation_id=e.id
    join teviq_billing_private.regional_website_installation_revisions revision
      on (revision.installation_id,revision.revision)=(bound.installation_id,bound.installation_revision)
      and revision.issuer_id='teviq-website-qa-issuer'
      and revision.approved_origin='https://teviq-in-git-staging-teviq-ai.vercel.app'
    where e.total_tokens>0 and (exists (
      select from teviq_billing_private.regional_trial_website_reply_proofs proof
      join teviq_billing_private.regional_trial_holds held on held.reservation_id=proof.reservation_id
      where proof.operation_id=e.id and proof.published_at is not null and held.settled_at is not null
        and held.actual_tokens=e.total_tokens
    ) or exists (
      select from teviq_billing_private.regional_website_reply_proofs proof
      join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=proof.operation_id
      where proof.operation_id=e.id and proof.published_at is not null and admission.brand_id=p_brand
        and admission.channel='widget'
    ))
  ), sessions as (
    select reply.*,sum(case when reply.prior is null or reply.created_at-reply.prior>interval '30 minutes'
      then 1 else 0 end) over (partition by reply.customer order by reply.created_at,reply.id) as session_no
    from exact_replies reply
  ), matched as (
    select count(distinct (s.customer,s.session_no)) as conversations,count(*) as replies,
      coalesce(sum(s.total_tokens),0) as units from sessions s cross join report_window w
    where s.created_at>=w.starts_at and s.created_at<w.ends_at
      and s.usage_at>=w.starts_at and s.usage_at<w.ends_at
  ), total as (
    select coalesce(sum(e.total_tokens),0) as units from report_window w
    join public.ai_usage_events e on e.brand_id=p_brand and e.channel='widget' and e.status='completed'
      and e.created_at>=w.starts_at and e.created_at<w.ends_at
  )
  select case when a.allowed then jsonb_build_object(
    'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
    'consumedCredits',public.format_usage_credits(t.units),'matchedCredits',public.format_usage_credits(m.units),
    'aiConversations',m.conversations,'aiReplies',m.replies,
    'averageCredits',case when m.conversations>=10 and 5*m.units>=4*t.units
      then public.format_usage_credits(ceil(m.units::numeric/m.conversations)) end,
    'sampleStatus',case when m.conversations<10 or 5*m.units<4*t.units then 'insufficient' else 'measured' end
  ) end from access a cross join matched m cross join total t
$$;

revoke all on function teviq_billing_private.matches_isolated_website_qa_operation(text,uuid,bytea)
from public,anon,authenticated,service_role;
revoke all on function
  public.claim_isolated_website_qa_operation(text,bytea,text,uuid,integer,text,uuid,timestamptz,text,timestamptz,text,bytea),
  public.begin_isolated_website_qa_call(text,bytea,uuid,text,integer,integer),
  public.finish_isolated_website_qa_call(text,bytea,uuid,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  public.publish_isolated_website_qa_reply(text,bytea,uuid,uuid,text),
  public.read_isolated_website_qa_reply(text,bytea,uuid),
  public.read_isolated_website_qa_usage(text,text,date,date)
from public,anon,authenticated,service_role;
grant execute on function
  public.claim_isolated_website_qa_operation(text,bytea,text,uuid,integer,text,uuid,timestamptz,text,timestamptz,text,bytea),
  public.begin_isolated_website_qa_call(text,bytea,uuid,text,integer,integer),
  public.finish_isolated_website_qa_call(text,bytea,uuid,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  public.publish_isolated_website_qa_reply(text,bytea,uuid,uuid,text),
  public.read_isolated_website_qa_reply(text,bytea,uuid),
  public.read_isolated_website_qa_usage(text,text,date,date)
to service_role;
