-- Disposable signed native Workspace fixture. Use the production-equivalent
-- support erase routine against isolated staging inside a rollback.
do $regional_proof_erasure$
declare
  brand constant text := 'regional-admission-native';
  customer constant text := 'NativeAdmissionErasureCustomer';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  reservation constant uuid := 'beef0000-0000-4000-8000-000000000079';
  reply constant text := 'Synthetic erasure evidence.';
  inbox_id bigint;
  dispatch uuid;
  status text;
begin
  select id into strict inbox_id from public.channel_message_inbox
    where brand_id=brand and customer_id='NativeAdmissionCustomer' and reply_operation_id=operation;
  update public.channel_message_inbox set customer_id=customer where id=inbox_id;
  status := teviq_billing_private.admit_regional_meta_prepaid_grace(
    reservation,brand,'USD','whatsapp','fixture',1000,20000,inbox_id,worker,operation);
  if status is distinct from 'reserved' then raise exception 'Synthetic grace hold failed: %',status; end if;
  dispatch := (teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'dispatchId')::uuid;
  status := teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
    'req_stageErasureFixture','chatcmpl-stageErasureFixture',200,3,2,5,null,null,reply);
  if status is distinct from 'recorded' then raise exception 'Synthetic receipt failed: %',status; end if;
  status := teviq_billing_private.settle_regional_groq_usage(brand,reservation,dispatch);
  if status is distinct from 'settled' then raise exception 'Synthetic settlement failed: %',status; end if;
  status := teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,reply);
  if status is distinct from 'published' then raise exception 'Synthetic publication failed: %',status; end if;

  perform public.erase_customer_support_records(brand,customer,true);
  if not exists (select from public.channel_message_inbox erased
      where erased.id=inbox_id and erased.customer_id='erased:'||inbox_id::text
        and erased.reply is null and erased.regional_reservation_id=reservation)
    or exists (select from teviq_billing_private.regional_meta_reply_proofs where reservation_id=reservation)
    or not exists (select from teviq_billing_private.regional_groq_receipts where reservation_id=reservation and total_tokens=5)
  then raise exception 'In-place support erasure did not separate content proof from financial evidence'; end if;
  status := teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
    'req_stageErasureFixture','chatcmpl-stageErasureFixture',200,3,2,5,null,null,reply);
  if status is distinct from 'reply_proof_unavailable'
    or teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,reply)
      is distinct from 'publication_unavailable'
  then raise exception 'Exact provider replay restored erased support proof: %',status; end if;
end;
$regional_proof_erasure$;
