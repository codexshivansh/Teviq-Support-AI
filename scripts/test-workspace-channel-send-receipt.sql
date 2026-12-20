do $$
declare
  brand text := 'qa-channel-receipt-' || gen_random_uuid();
  channel_name text;
  event_id bigint;
  worker uuid := gen_random_uuid();
  receipt text;
  transition_rpc text := 'public.transition_channel_message(bigint,uuid,text,text,text,text)';
begin
  if has_function_privilege('anon',transition_rpc,'execute')
    or has_function_privilege('authenticated',transition_rpc,'execute')
    or not has_function_privilege('service_role',transition_rpc,'execute')
  then raise exception 'Incorrect channel transition privileges'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Channel receipt QA','fashion','English',true);
  foreach channel_name in array array['whatsapp','instagram'] loop
    receipt := channel_name || '-receipt';
    insert into public.channel_message_inbox
      (channel,account_id,message_id,brand_id,customer_id,message,event_at,status,reply,worker_id,lease_until)
    values
      (channel_name,brand,brand,brand,'customer','Question',now(),'sending','Answer',worker,now()+interval '5 minutes')
    returning id into event_id;

    set local role service_role;
    if public.transition_channel_message(event_id,worker,'sent')
      or public.transition_channel_message(event_id,worker,'sent',null,E'\t\n ')
    then raise exception 'Send completed without a provider receipt'; end if;
    if public.transition_channel_message(event_id,gen_random_uuid(),'sent',null,receipt)
    then raise exception 'Invalid worker completed a send'; end if;
    if channel_name = 'whatsapp' then
      if not public.transition_channel_message(event_id,worker,'sent',null,receipt)
      then raise exception 'Valid provider acceptance could not be recorded'; end if;
    elsif not public.transition_channel_message(event_id,worker,'needs_review',null,null,'processing_or_delivery_uncertain')
    then raise exception 'Unknown provider outcome could not be held for review'; end if;
    reset role;

    if channel_name = 'whatsapp' and not exists (
      select from public.channel_message_inbox where id=event_id and status='sent' and provider_message_id=receipt
    ) then raise exception 'Verified receipt was not retained'; end if;
    if channel_name = 'instagram' and not exists (
      select from public.channel_message_inbox where id=event_id and status='needs_review'
        and provider_message_id is null and reply='Answer' and error_code='processing_or_delivery_uncertain'
    ) then raise exception 'Unverified send and saved reply were not held for review'; end if;
  end loop;
end $$;
