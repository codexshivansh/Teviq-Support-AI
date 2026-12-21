-- Run after the credit conversation analytics fixture in the same transaction.
do $test$
declare
  day date := (now() at time zone 'Asia/Kolkata')::date-1;
  midnight timestamptz := (day+1)::timestamp at time zone 'Asia/Kolkata';
  current_day text := to_char(day,'YYYY-MM-DD');
  next_day text := to_char(day+1,'YYYY-MM-DD');
  report jsonb;
  shared_report jsonb;
  foreign_only jsonb;
begin
  insert into public.chat_logs(brand_id,channel,customer_id,reply,source,created_at)
  values ('credit-trial-qa','instagram','credit-midnight','Team reply before midnight','human_agent',midnight-interval '5 minutes'),
    ('credit-trial-qa','instagram','credit-midnight','Team reply after midnight','human_agent',midnight+interval '5 minutes'),
    ('credit-trial-other-qa','instagram','credit-midnight','Foreign reply','human_agent',midnight+interval '4 minutes');

  set local role service_role;
  report:=public.read_customer_credit_usage('credit-trial-qa','credit-owner',day,day+1);
  if report->'dailyChannels' is distinct from jsonb_build_array(
    jsonb_build_object('day',current_day,'channel','instagram','credits','1',
      'aiConversations',1,'humanConversations',1,'aiReplies',1,'humanReplies',1),
    jsonb_build_object('day',current_day,'channel','whatsapp','credits','3.2',
      'aiConversations',1,'humanConversations',1,'aiReplies',3,'humanReplies',3),
    jsonb_build_object('day',current_day,'channel','website','credits','7.4',
      'aiConversations',6,'humanConversations',0,'aiReplies',6,'humanReplies',0),
    jsonb_build_object('day',next_day,'channel','instagram','credits','0',
      'aiConversations',0,'humanConversations',1,'aiReplies',0,'humanReplies',1))
    or report->>'consumedCredits'<>'11.6'
    or report#>>'{conversations,human}'<>'2'
    or report#>>'{conversations,humanReplies}'<>'5'
    or report->'daily' is distinct from jsonb_build_array(jsonb_build_object('day',current_day,'credits','11.6')) then
    raise exception 'History must reconcile credits and count sessions separately within each period: %',report;
  end if;

  shared_report:=public.read_shared_workspace_credit_usage('credit-trial-qa','credit-admin',day,day+1);
  foreign_only:=public.read_customer_credit_usage('credit-trial-qa','credit-other-owner',day,day+1);
  if shared_report is distinct from (report-'includedCredits'-'purchasedCredits')
    or foreign_only is not null
    or public.read_shared_workspace_credit_usage('credit-trial-qa','credit-manager',day,day+1) is not null
    or has_function_privilege('service_role','public.build_reconciled_credit_usage(text,date,date)','execute') then
    raise exception 'Daily channel history exceeded the existing access scope';
  end if;

  report:=public.read_customer_credit_usage('credit-trial-qa','credit-owner',day-1,day-1);
  if report->'dailyChannels' is distinct from '[]'::jsonb or report->>'consumedCredits'<>'0' then
    raise exception 'An empty period should contain no invented activity';
  end if;
  reset role;
end;
$test$;
