-- Reuse the real signed native regional cycle, reviewed owner, original
-- currency and posted lot. Run each funding mode against the same baseline.
do $website_reply$
declare
  brand constant text := 'regional-admission-native';
  customer constant text := 'widget_beef0000-0000-4000-8000-000000000101';
  request constant uuid := 'beef0000-0000-4000-8000-000000000102';
  install constant uuid := 'beef0000-0000-4000-8000-000000000103';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  origin constant text := 'https://shop.example.test';
  payment constant text := 'pay_AdmissionNative';
  session_fp constant bytea := decode(repeat('ab',32),'hex');
  proof_digest constant bytea := decode(repeat('ac',32),'hex');
  reply constant text := E'Your order is confirmed.\nYou can track it with your receipt.';
  expiry constant timestamptz := clock_timestamp()+interval '1 hour';
  mode text;
  history uuid;
  operation uuid;
  dispatch uuid;
  outcome jsonb;
begin
  if has_function_privilege('service_role',
      'teviq_billing_private.read_regional_website_cached_reply(text,uuid,bytea)','execute')
    or has_function_privilege('authenticated',
      'teviq_billing_private.publish_regional_website_reply(text,uuid,bytea,uuid,text)','execute')
    or has_table_privilege('anon','teviq_billing_private.regional_website_reply_proofs','select')
  then raise exception 'Website reply authority became directly callable'; end if;

  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','fixture:website-review')
      is distinct from 'assigned'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      brand,install,1,'user_RegionalAdmissionNative',origin,'issuer.fixture','review:website'
    ) is distinct from 'registered'
  then raise exception 'Failed to establish the signed Website fixture'; end if;

  foreach mode in array array['prepaid_grace','paid_included','paid_included_prepaid'] loop
    begin
      if mode<>'prepaid_grace' then
        update teviq_billing_private.regional_paid_cycles
          set period_end=period_start+interval '31 days' where payment_id=payment;
      end if;
      if mode='paid_included_prepaid' then
        insert into public.ai_usage_events(brand_id,usage_day,channel,model,reserved_tokens,created_at,id)
        values(brand,(clock_timestamp() at time zone 'Asia/Kolkata')::date-1,
          'whatsapp','fixture',999500,clock_timestamp()-interval '1 day',gen_random_uuid()) returning id into history;
        insert into teviq_billing_private.regional_funded_admissions(reservation_id,brand_id,currency,channel,
          contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,
          maximum_tokens,admitted_at,execution_before,funding_mode)
        values(history,brand,'USD','whatsapp',contract,payment,9999,gen_random_uuid(),'credit-recharge-usd-v1',399,
          999500,clock_timestamp()-interval '1 day',clock_timestamp()-interval '23 hours','paid_included');
      end if;

      if teviq_billing_private.record_verified_regional_website_bootstrap(
        brand,install,1,origin,'issuer.fixture',gen_random_uuid(),clock_timestamp()+interval '2 minutes',
        session_fp,proof_digest) is distinct from 'recorded' then raise exception 'Bootstrap setup failed'; end if;
      operation := (teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,repeat('b',64),proof_digest
      )->>'id')::uuid;
      outcome := teviq_billing_private.begin_regional_website_funded_call(brand,operation,session_fp,'fixture',1000,20000);
      dispatch := (outcome->>'dispatchId')::uuid;
      if dispatch is null or not exists (
        select from teviq_billing_private.regional_funded_admissions
        where reservation_id=operation and channel='widget' and inbox_id is null and reply_operation_id=operation
          and funding_mode=mode
      ) then raise exception 'Expected Website admission in %: %',mode,outcome; end if;

      if teviq_billing_private.finalize_regional_website_groq_reply(
          brand,operation,session_fp,gen_random_uuid(),'req_webUnknown','chatcmpl-webUnknown',200,400,300,700,'fixture',0,reply
        )->>'receiptState' is distinct from 'dispatch_unavailable'
        or teviq_billing_private.finalize_regional_website_groq_reply(
          brand,operation,session_fp,dispatch,'req_webUnknown',null,502,null,null,null,null,null,reply
        )->>'receiptState' is distinct from 'recovery_required'
        or teviq_billing_private.publish_regional_website_reply(brand,operation,session_fp,dispatch,reply)
          is distinct from 'publication_unavailable'
      then raise exception 'Unavailable or ambiguous transport produced a reply'; end if;

      begin
        if teviq_billing_private.record_regional_groq_receipt(
          brand,operation,operation,dispatch,'req_webNumeric','chatcmpl-webNumeric',200,1,1,2,'fixture',0
        ) is distinct from 'recorded' then raise exception 'Numeric-only fixture lost receipt identity'; end if;
        outcome := teviq_billing_private.finalize_regional_website_groq_reply(
          brand,operation,session_fp,dispatch,'req_webNumeric','chatcmpl-webNumeric',200,1,1,2,'fixture',0,reply
        );
        if outcome is distinct from '{"receiptState":"already_recorded","replyState":"reply_unavailable","settlementState":"settled"}'::jsonb
          or exists (select from teviq_billing_private.regional_website_reply_proofs where operation_id=operation)
        then raise exception 'Historical numeric receipt gained a retroactive reply'; end if;
        raise exception using errcode='RWR01',message='restore_numeric_fixture';
      exception when sqlstate 'RWR01' then null;
      end;

      begin
        perform public.erase_customer_support_records(brand,customer,true);
        outcome := teviq_billing_private.finalize_regional_website_groq_reply(
          brand,operation,session_fp,dispatch,'req_webErased','chatcmpl-webErased',200,400,300,700,'fixture',0,reply
        );
        if outcome is distinct from '{"receiptState":"recorded","replyState":"reply_unavailable","settlementState":"settled"}'::jsonb
          or exists (select from teviq_billing_private.regional_website_reply_proofs where operation_id=operation)
          or (select total_tokens from public.ai_usage_events where id=operation) is distinct from 700
        then raise exception 'Erasure affected settlement or recreated reply evidence in %: %',mode,outcome; end if;
        raise exception using errcode='RWR01',message='restore_late_receipt_fixture';
      exception when sqlstate 'RWR01' then null;
      end;

      outcome := teviq_billing_private.finalize_regional_website_groq_reply(
        brand,operation,session_fp,dispatch,'req_webExact','chatcmpl-webExact',200,400,300,700,'fixture',0,reply
      );
      if outcome is distinct from '{"receiptState":"recorded","replyState":"bound","settlementState":"settled"}'::jsonb
        or teviq_billing_private.finalize_regional_website_groq_reply(
          brand,operation,session_fp,dispatch,'req_webExact','chatcmpl-webExact',200,400,300,700,'fixture',0,'altered'
        )->>'replyState' is distinct from 'reply_conflict'
        or teviq_billing_private.publish_regional_website_reply(brand,operation,session_fp,dispatch,'altered')
          is distinct from 'reply_conflict'
        or teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
          is distinct from 'unavailable'
      then raise exception 'Exact settled receipt or unpublished response fence failed in %: %',mode,outcome; end if;

      -- Initial publication and replay still work with a live, exact session
      -- after the inference-only bootstrap deadline elapsed.
      update teviq_billing_private.regional_website_widget_operations
        set verified_at=clock_timestamp()-interval '1 minute',bootstrap_before=clock_timestamp()-interval '1 second'
        where operation_id=operation;
      if teviq_billing_private.publish_regional_website_reply(brand,operation,session_fp,dispatch,reply)
          is distinct from 'published'
        or teviq_billing_private.publish_regional_website_reply(brand,operation,session_fp,dispatch,reply)
          is distinct from 'already_published'
        or public.claim_widget_chat_operation(brand,customer,request,repeat('b',64),expiry)->>'state'
          is distinct from 'unavailable'
      then raise exception 'Exact Website publication or legacy read fence failed in %',mode; end if;

      outcome := teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp);
      if outcome->>'state' is distinct from 'completed' or outcome->>'status' is distinct from '200'
        or outcome->'body' is distinct from jsonb_build_object('reply',reply,'source','groq')
        or not coalesce((outcome->>'deliverBefore')::timestamptz between clock_timestamp() and expiry,false)
        or teviq_billing_private.read_regional_website_cached_reply(brand,operation,proof_digest)->>'state'
          is distinct from 'unavailable'
      then raise exception 'Cached reply bytes or delivery deadline were not exact in %: %',mode,outcome; end if;

      insert into public.conversation_handoffs(brand_id,channel,customer_id,paused)
        values (brand,'widget',customer,true);
      if teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
          is distinct from 'unavailable' then raise exception 'Human takeover did not block cached delivery'; end if;
      delete from public.conversation_handoffs where brand_id=brand and channel='widget' and customer_id=customer;
      begin
        perform teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'paused','fixture:paused');
        if teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
            is distinct from 'unavailable' then raise exception 'Paused rail returned cached content'; end if;
        raise exception using errcode='RWR01',message='restore_current_rail';
      exception when sqlstate 'RWR01' then null;
      end;
      begin
        update teviq_billing_private.widget_chat_operations set response='{"reply":"tampered","source":"groq"}'
          where id=operation;
        if teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
            is distinct from 'unavailable' then raise exception 'Changed cached content was delivered'; end if;
        update teviq_billing_private.widget_chat_operations
          set response='{"reply":"tampered","source":"groq","sessionToken":"unsupported field"}' where id=operation;
        update teviq_billing_private.regional_website_reply_proofs
          set reply_sha256=(select sha256(convert_to(response::text,'UTF8'))
            from teviq_billing_private.widget_chat_operations where id=operation) where operation_id=operation;
        if teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
            is distinct from 'unavailable' then raise exception 'Noncanonical cached fields were delivered'; end if;
        raise exception using errcode='RWR01',message='restore_cached_body';
      exception when sqlstate 'RWR01' then null;
      end;
      begin
        update teviq_billing_private.widget_chat_operations set expires_at=clock_timestamp()-interval '1 second'
          where id=operation;
        if teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
            is distinct from 'unavailable' then raise exception 'An expired signed session returned cached content'; end if;
        raise exception using errcode='RWR01',message='restore_session_expiry';
      exception when sqlstate 'RWR01' then null;
      end;
      if not teviq_billing_private.revoke_regional_website_installation(
          brand,install,1,'user_RegionalAdmissionNative','review:revocation')
        or teviq_billing_private.read_regional_website_cached_reply(brand,operation,session_fp)->>'state'
          is distinct from 'unavailable'
      then raise exception 'A revoked installation returned a settled reply'; end if;

      perform public.erase_customer_support_records(brand,customer,true);
      if exists (select from teviq_billing_private.regional_website_reply_proofs where operation_id=operation)
        or not exists (select from teviq_billing_private.regional_groq_receipts where reservation_id=operation)
        or teviq_billing_private.publish_regional_website_reply(brand,operation,session_fp,dispatch,reply)
          is distinct from 'publication_unavailable'
      then raise exception 'Erasure retained a reply proof or affected its receipt'; end if;

      raise exception using errcode='RWR01',message='restore_website_mode';
    exception when sqlstate 'RWR01' then null;
    end;
  end loop;
end;
$website_reply$;
