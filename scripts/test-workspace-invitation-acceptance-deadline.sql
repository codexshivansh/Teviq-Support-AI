create temporary sequence workspace_invite_write_seen;

create function pg_temp.wait_at_workspace_invite_outbox()
returns trigger language plpgsql as $$
begin
  perform nextval('pg_temp.workspace_invite_write_seen');
  perform pg_sleep_until(current_setting('teviq.test_invite_deadline')::timestamptz + interval '10 milliseconds');
  return old;
end;
$$;

create trigger wait_at_workspace_invite_outbox before delete on public.workspace_invitation_email_outbox
for each row when (old.encrypted_code @> '{"fixture":"acceptance-deadline"}')
execute function pg_temp.wait_at_workspace_invite_outbox();

do $fixture$
declare
  scenario text;
  brand text;
  owner_id text;
  recipient_id text;
  email text := 'delivered+acceptance-deadline@resend.dev';
  subscription uuid;
  invite uuid;
  deadline timestamptz;
  result text;
  writes bigint := 0;
  token_hash text;
begin
  foreach scenario in array array['invite','entitlement','valid'] loop
    brand := 'qa-invite-deadline-' || gen_random_uuid()::text;
    owner_id := brand || '-owner';
    recipient_id := brand || '-recipient';
    subscription := gen_random_uuid();
    token_hash := replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','');

    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Invitation deadline QA','fashion','en',true);
    insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
    values (brand,owner_id,owner_id);
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
      paid_until,trial_started_at,trial_ends_at,access_started_at)
    values (subscription,brand,owner_id,'standard-test-v1','fixture',249900,'INR','["widget","whatsapp"]',
      30,30000,'fixture',now()+interval '1 day',now()-interval '32 days',now()-interval '29 days',now()-interval '32 days');
    insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
    values (gen_random_uuid(),brand,subscription,now()-interval '29 days',now()+interval '1 day','paid',3000000);
    invite := public.reserve_workspace_team_invitation_with_overrides(brand,owner_id,email,'viewer',token_hash,
      '{"knowledge.read":true}',email,'{"fixture":"acceptance-deadline"}');
    if invite is null then raise exception 'Invitation deadline fixture was not reserved'; end if;

    deadline := clock_timestamp() + interval '1 second';
    if scenario = 'invite' then
      update public.workspace_team_invitations set created_at=deadline-interval '48 hours',expires_at=deadline where id=invite;
    elsif scenario = 'entitlement' then
      update public.billing_subscriptions set paid_until=deadline where id=subscription;
      update public.ai_usage_cycles set period_end=deadline where subscription_id=subscription;
    else
      deadline := clock_timestamp();
    end if;
    perform set_config('teviq.test_invite_deadline',deadline::text,true);
    set local role service_role;
    result := public.accept_workspace_team_invitation(token_hash,recipient_id,array[email]);
    reset role;

    writes := writes + 1;
    if (select last_value from pg_temp.workspace_invite_write_seen) <> writes or clock_timestamp() <= deadline then
      raise exception 'The % scenario did not reach the simulated slow outbox write',scenario;
    end if;

    if scenario = 'valid' then
      if result is distinct from brand or not public.workspace_team_read_allowed(brand,recipient_id,'knowledge.read')
        or not exists(select from public.workspace_team_invitations where id=invite and accepted_user_id=recipient_id)
        or not exists(select from public.workspace_team_member_audit where brand_id=brand and member_user_id=recipient_id)
        or exists(select from public.workspace_invitation_email_outbox where invitation_id=invite) then
        raise exception 'A current invitation did not preserve its normal acceptance effects';
      end if;
    elsif result is not null
      or exists(select from public.workspace_team_members where brand_id=brand and user_id=recipient_id)
      or exists(select from public.workspace_team_permission_overrides where brand_id=brand and user_id=recipient_id)
      or exists(select from public.workspace_team_member_audit where brand_id=brand and member_user_id=recipient_id)
      or exists(select from public.workspace_member_email_outbox where brand_id=brand)
      or not exists(select from public.workspace_team_invitations where id=invite and accepted_at is null and revoked_at is null)
      or not exists(select from public.workspace_invitation_email_outbox where invitation_id=invite and state='queued') then
      raise exception 'The % deadline passed without rolling back workspace invitation acceptance',scenario;
    end if;
  end loop;
end;
$fixture$;
