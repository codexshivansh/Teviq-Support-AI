do $fixture$
declare
  workspace text := 'qa-receipt-conflicts-' || gen_random_uuid();
  wallet_alert uuid := gen_random_uuid();
  member_event uuid := gen_random_uuid();
  wallet_email uuid := gen_random_uuid();
  member_email uuid := gen_random_uuid();
  recipient text := 'delivered+receipt-conflict@resend.dev';
  sent_at timestamptz := date_trunc('second',now()) - interval '1 minute';
  observation record;
  wallet jsonb;
  member jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (workspace,'Receipt conflict QA','fashion','en',true);
  insert into public.ai_wallet_usage_alerts(id,brand_id,kind)
    values (wallet_alert,workspace,'low_prepaid');
  insert into public.workspace_team_member_audit(id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
    values (member_event,workspace,'qa-owner','qa-member','active','suspended',sent_at);
  update public.ai_wallet_alert_emails set status='accepted',accepted_at=sent_at,
    attempt_count=1,provider_email_id=wallet_email,delivery_recipient=recipient where alert_id=wallet_alert;
  update public.workspace_member_email_outbox set state='accepted',attempts=1,
    provider_id=member_email,delivery_recipient=recipient where event_id=member_event;

  set local role service_role;
  for observation in
    select * from (values
      (1,'delivered',interval '0 seconds','delivered',false),
      (2,'delivered',interval '0 seconds','delivered',false),
      (3,'bounced',interval '0 seconds',null,true),
      (4,'delayed',interval '1 second',null,true),
      (5,'failed',interval '2 seconds','failed',false),
      (6,'complained',interval '1 second','complained',false)
    ) as cases(sequence,event_type,event_offset,expected_type,expected_conflict)
    order by sequence
  loop
    if public.record_tagged_wallet_alert_delivery(wallet_alert,recipient,'msg_'||gen_random_uuid(),
        wallet_email,observation.event_type,sent_at+observation.event_offset) is distinct from 'recorded'
      or public.record_tagged_workspace_member_email_delivery(member_event,recipient,'msg_'||gen_random_uuid(),
        member_email,observation.event_type,sent_at+observation.event_offset) is distinct from 'recorded' then
      raise exception 'Tagged receipt fixture could not record case %',observation.sequence;
    end if;
    wallet := public.wallet_alert_delivery_review(workspace)->'alerts'->0;
    member := public.workspace_member_email_delivery_review(workspace,member_event);
    if (wallet->>'delivery_status') is distinct from observation.expected_type
      or (member->>'deliveryStatus') is distinct from observation.expected_type
      or (wallet ? 'delivery_conflict') is distinct from observation.expected_conflict
      or (member ? 'deliveryConflict') is distinct from observation.expected_conflict
      or wallet->>'status' is distinct from 'accepted'
      or member->>'state' is distinct from 'accepted'
      or (observation.expected_conflict and (wallet->>'delivery_at' is not null or member->>'deliveryAt' is not null)) then
      raise exception 'Wallet or membership receipt review returned the wrong outcome for case %',observation.sequence;
    end if;
  end loop;
  if public.workspace_member_email_delivery_review(workspace||'-other',member_event) is not null
    or public.wallet_alert_delivery_review(workspace||'-other')->'alerts' is distinct from '[]'::jsonb
    or wallet ? 'provider_email_id' or member ? 'provider_id'
    or has_function_privilege('authenticated','public.wallet_alert_delivery_review(text)','execute')
    or has_function_privilege('anon','public.workspace_member_email_delivery_review(text,uuid)','execute') then
    raise exception 'Receipt review exposed a private identifier or crossed a scope boundary';
  end if;
  reset role;
end
$fixture$;
