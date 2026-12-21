do $test$
declare
  operation uuid;
  first_operation uuid;
  unmatched_operation uuid := gen_random_uuid();
  replay_inbox_id bigint;
  reply_id uuid;
  pending_operation uuid := gen_random_uuid();
  reservation uuid;
  status text;
  n integer;
  customer text;
  delivery_channel text;
  day date := (now() at time zone 'Asia/Kolkata')::date-1;
  starts_at timestamptz := day::timestamp at time zone 'Asia/Kolkata';
  timestamp_at timestamptz;
  report jsonb;
  shared_report jsonb;
begin
  if has_function_privilege('anon','public.reserve_funded_chat_usage(uuid,text,text,text,integer,integer,bigint,uuid,text,integer)','execute')
    or has_function_privilege('authenticated','public.read_customer_credit_usage(text,text,date,date)','execute') then
    raise exception 'Credit conversation access must remain service-only';
  end if;
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at)
    values('whatsapp','credit-operation-account','credit-operation-message','credit-trial-qa','credit-inbox','Fixture text',now())
    returning id,reply_operation_id into replay_inbox_id,reply_id;
  if reply_id is null then raise exception 'New inbox event needs a durable operation identifier'; end if;
  if not exists(select from public.claim_channel_message(gen_random_uuid())
    where id=replay_inbox_id and reply_operation_id=reply_id) then
    raise exception 'The worker claim lost the durable operation identifier';
  end if;
  -- The existing claim flags an interrupted generation for review and its
  -- operation stays bound if an operator authorizes another attempt.
  update public.channel_message_inbox set status='pending',worker_id=null,lease_until=null where id=replay_inbox_id;
  if not exists(select from public.claim_channel_message(gen_random_uuid())
    where id=replay_inbox_id and reply_operation_id=reply_id) then
    raise exception 'An inbox retry changed the operation identifier';
  end if;

  -- Three requests in the same WhatsApp session include a provider retry
  -- and two chat rows. Activity more than 30 minutes apart opens a new session.
  for n in 1..11 loop
    operation := gen_random_uuid();
    if n=1 then first_operation:=operation; end if;
    delivery_channel := case when n<=3 then 'whatsapp' when n=4 then 'instagram' else 'widget' end;
    customer := case when n<=4 then 'credit-conversation' else 'credit-conversation-'||n end;
    timestamp_at := starts_at + case when n=1 then interval '4 minutes' when n=2 then interval '24 minutes'
      when n=3 then interval '55 minutes' else make_interval(mins=>n) end;
    reservation := gen_random_uuid();
    status := public.reserve_funded_chat_usage(reservation,'credit-trial-qa',delivery_channel,
      'openai/gpt-oss-20b',2500,1000000,199000000,operation,'customer',1);
    if status<>'allowed' then raise exception 'Attributed checkout trial did not reserve: %',status; end if;
    perform public.settle_funded_ai_usage(reservation,900,100,1000);
    update public.ai_wallet_reservations set created_at=timestamp_at where id=reservation;
    insert into public.chat_logs(id,brand_id,channel,customer_id,message,reply,source,created_at)
    values(operation,'credit-trial-qa',delivery_channel,customer,'Fixture message','Fixture reply','groq',timestamp_at);
  end loop;

  reservation:=gen_random_uuid();
  if public.reserve_funded_chat_usage(reservation,'credit-trial-qa','whatsapp','openai/gpt-oss-20b',2500,
    1000000,199000000,first_operation,'customer',1) is distinct from 'duplicate'
    or exists(select from public.ai_usage_events where id=reservation) then
    raise exception 'A replay reserved capacity again';
  end if;
  reservation:=gen_random_uuid();
  if public.reserve_funded_chat_usage(reservation,'credit-trial-qa','whatsapp','openai/gpt-oss-20b',2500,
    1000000,199000000,first_operation,'customer',2) is distinct from 'allowed' then
    raise exception 'The second distinct provider attempt did not reserve';
  end if;
  perform public.settle_funded_ai_usage(reservation,100,100,200);
  update public.ai_wallet_reservations set created_at=starts_at+interval '4 minutes' where id=reservation;

  foreach customer in array array['playground','customer'] loop
    reservation:=gen_random_uuid();
    perform public.reserve_funded_chat_usage(reservation,'credit-trial-qa','widget','openai/gpt-oss-20b',
      2500,1000000,199000000,case when customer='customer' then unmatched_operation else gen_random_uuid() end,customer,1);
    perform public.settle_funded_ai_usage(reservation,150,50,200);
    update public.ai_wallet_reservations set created_at=starts_at+interval '20 minutes' where id=reservation;
  end loop;
  reservation:=gen_random_uuid();
  perform public.reserve_funded_chat_usage(reservation,'credit-trial-qa','widget','openai/gpt-oss-20b',
    2500,1000000,199000000,pending_operation,'customer',1);
  perform public.settle_funded_ai_usage(reservation,null,null,null);
  update public.ai_wallet_reservations set created_at=starts_at+interval '25 minutes' where id=reservation;

  insert into public.chat_logs(brand_id,channel,customer_id,message,reply,source,created_at)
  values('credit-trial-qa','whatsapp','credit-conversation',null,'Fixture team reply','human_agent',starts_at+interval '6 minutes'),
    ('credit-trial-qa','whatsapp','credit-conversation',null,'Fixture team reply','human_agent',starts_at+interval '7 minutes'),
    ('credit-trial-qa','whatsapp','credit-conversation',null,'Fixture team reply','human_agent',starts_at+interval '85 minutes'),
    ('credit-trial-other-qa','widget','credit-conversation',null,'Foreign reply','human_agent',starts_at+interval '6 minutes');
  -- This content shares a local ID only because no same-ID row was created.
  -- The mismatched tenant must not attribute its reply to the held operation.
  insert into public.chat_logs(id,brand_id,channel,customer_id,message,reply,source,created_at)
    values(unmatched_operation,'credit-trial-other-qa','widget','foreign','Fixture message','Fixture reply','groq',starts_at+interval '20 minutes');

  report:=public.read_customer_credit_usage('credit-trial-qa','credit-owner',day,day);
  if report->>'consumedCredits'<>'11.6' or report->>'includedCredits'<>'11.6'
    or report->>'purchasedCredits'<>'0' or report->>'completedRequests'<>'14' or report->>'pendingRequests'<>'1'
    or report->'channels'<>jsonb_build_object('website','7.4','whatsapp','3.2','instagram','1')
    or report->'conversations'<>jsonb_build_object('ai',10,'human',2,'aiReplies',11,'humanReplies',3,
      'matchedCredits','11.2','playgroundCredits','0.2','otherCredits','0.2','averageCredits','1.12')
    or report->'daily'<>jsonb_build_array(jsonb_build_object('day',to_char(day,'YYYY-MM-DD'),'credits','11.6')) then
    raise exception 'Credit messages and ledger should reconcile: %',report;
  end if;
  if public.read_customer_credit_usage('credit-trial-qa','credit-other-owner',day,day) is not null then
    raise exception 'Cross-workspace credit report must stay private';
  end if;
  insert into public.workspace_team_members (brand_id,user_id,role,status) values
    ('credit-trial-qa','credit-manager','manager','active'),
    ('credit-trial-qa','credit-viewer','viewer','active');
  set local role service_role;
  shared_report:=public.read_shared_workspace_credit_usage('credit-trial-qa','credit-manager',day,day);
  if shared_report is distinct from (report-'includedCredits'-'purchasedCredits')
    or public.read_customer_credit_usage('credit-trial-qa','credit-manager',day,day) is not null
    or public.read_shared_workspace_credit_usage('credit-trial-qa','credit-viewer',day,day) is not null
    or public.read_shared_workspace_credit_usage('credit-trial-qa','credit-other-owner',day,day) is not null
    or has_function_privilege('authenticated','public.read_shared_workspace_credit_usage(text,text,date,date)','execute')
    or has_function_privilege('service_role','public.build_reconciled_credit_usage(text,date,date)','execute') then
    raise exception 'Shared credit usage must reconcile without exposing funding or bypassing Analytics permissions';
  end if;
  reset role;
  update public.workspace_team_members set status='suspended'
    where brand_id='credit-trial-qa' and user_id='credit-manager';
  if public.read_shared_workspace_credit_usage('credit-trial-qa','credit-manager',day,day) is not null then
    raise exception 'Suspended member retained shared credit usage';
  end if;

  -- The privacy workflow removes chat logs by customer and workspace. The
  -- opaque reservation still contributes to exact credits afterward.
  perform public.erase_customer_support_records('credit-trial-qa','credit-conversation-11',true);
  report:=public.read_customer_credit_usage('credit-trial-qa','credit-owner',day,day);
  if report->>'consumedCredits'<>'11.6' or report#>>'{conversations,aiReplies}'<>'10'
    or report#>>'{conversations,otherCredits}'<>'1.2'
    or public.read_shared_workspace_credit_usage('credit-trial-qa','credit-admin',day,day)
      is distinct from (report-'includedCredits'-'purchasedCredits') then
    raise exception 'Removing chat history must preserve the financial total';
  end if;

  insert into public.chat_logs(brand_id,channel,customer_id,message,source,created_at)
    values('credit-trial-qa','whatsapp','credit-conversation','Incoming message only','handoff',
      starts_at+interval '38 minutes');
  report:=public.read_customer_credit_usage('credit-trial-qa','credit-owner',day,day);
  if report#>>'{conversations,ai}'<>'8' or report#>>'{conversations,aiReplies}'<>'10'
    or report#>>'{conversations,human}'<>'1' or report->>'consumedCredits'<>'11.6' then
    raise exception 'An inbound event must bridge reply sessions without counting as a reply or charge';
  end if;
end;
$test$;
