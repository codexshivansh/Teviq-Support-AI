-- Run after the signed regional admission fixture inside a rollback.
do $website_cutover$
declare
  brand constant text := 'regional-admission-native';
  other_brand constant text := 'regional-website-cutover-legacy';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  customer constant text := 'widget_beef0000-0000-4000-8000-000000000141';
  cached_request constant uuid := 'beef0000-0000-4000-8000-000000000142';
  pending_request constant uuid := 'beef0000-0000-4000-8000-000000000143';
  new_request constant uuid := 'beef0000-0000-4000-8000-000000000144';
  expires constant timestamptz := clock_timestamp()+interval '1 hour';
  fingerprint constant text := repeat('c',64);
  saved_reply constant jsonb := '{"reply":"Earlier Website reply"}';
  pending_id uuid;
  other_id uuid;
  baseline_access text;
  baseline_deadline timestamptz;
  state text;
  result jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(other_brand,'Website cutover legacy QA','Software','English',true);
  baseline_access := public.billing_automated_channel_access(other_brand,'widget',1);
  baseline_deadline := public.funded_reply_delivery_deadline(other_brand,'widget');

  result := public.claim_widget_chat_operation(brand,customer,cached_request,fingerprint,expires);
  if result->>'state' is distinct from 'started'
    or not public.finish_widget_chat_operation((result->>'id')::uuid,brand,customer,saved_reply,200)
  then raise exception 'Could not prepare a pre-cutover cached reply'; end if;
  if public.claim_widget_chat_operation(brand,customer,cached_request,fingerprint,expires)->'body' is distinct from saved_reply
  then raise exception 'Pre-cutover replay changed'; end if;

  result := public.claim_widget_chat_operation(brand,customer,pending_request,fingerprint,expires);
  pending_id := (result->>'id')::uuid;
  if result->>'state' is distinct from 'started' or pending_id is null
  then raise exception 'Could not prepare an in-flight legacy operation'; end if;

  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','fixture:website-cutover')
    is distinct from 'assigned' then raise exception 'Could not enroll fixture'; end if;

  foreach state in array array['enabled','paused'] loop
    if state='paused' and teviq_billing_private.set_regional_meta_runtime_scope(
      brand,contract,'paused','fixture:website-cutover-paused'
    ) is distinct from 'state_changed' then raise exception 'Could not pause fixture'; end if;

    if public.claim_widget_chat_operation(brand,customer,cached_request,fingerprint,expires)
        is distinct from '{"state":"unavailable"}'::jsonb
      or public.claim_widget_chat_operation(brand,customer,new_request,fingerprint,expires)
        is distinct from '{"state":"unavailable"}'::jsonb
      or public.finish_widget_chat_operation(pending_id,brand,customer,saved_reply,200)
      or public.billing_automated_channel_access(brand,'widget',1) is distinct from 'channel_not_in_plan'
      or public.funded_reply_delivery_deadline(brand,'widget') is not null
    then raise exception 'Legacy Website authority survived regional %',state; end if;
  end loop;

  if exists (select from teviq_billing_private.widget_chat_operations where brand_id=brand and request_id=new_request)
    or exists (select from teviq_billing_private.widget_chat_operations where id=pending_id and response is not null)
    or not exists (select from teviq_billing_private.widget_chat_operations
      where brand_id=brand and request_id=cached_request and response=saved_reply)
  then raise exception 'Legacy data was changed by a cutover denial'; end if;

  result := public.claim_widget_chat_operation(other_brand,customer,new_request,fingerprint,expires);
  other_id := (result->>'id')::uuid;
  if result->>'state' is distinct from 'started' or other_id is null
    or not public.finish_widget_chat_operation(other_id,other_brand,customer,saved_reply,200)
    or public.billing_automated_channel_access(other_brand,'widget',1) is distinct from baseline_access
    or public.funded_reply_delivery_deadline(other_brand,'widget') is distinct from baseline_deadline
  then raise exception 'Unrelated legacy workspace changed'; end if;
  if public.claim_widget_chat_operation(other_brand,customer,new_request,fingerprint,expires)->'body'
      is distinct from saved_reply or has_function_privilege('anon','public.claim_widget_chat_operation(text,text,uuid,text,timestamptz)','execute')
  then raise exception 'Legacy replay or direct public RPC access changed'; end if;
end;
$website_cutover$;
