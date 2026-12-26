-- Trial events follow the verified or explicitly reviewed grant. An expiry
-- event is durable immediately but cannot be read or marked before its time.
create function teviq_billing_private.notify_regional_trial_lifecycle()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform teviq_billing_private.emit_workspace_notification(
    new.brand_id, 'trial_activated', new.id::text, new.starts_at, new.token_cap);
  perform teviq_billing_private.emit_workspace_notification(
    new.brand_id, 'trial_expired', new.id::text, new.expires_at);
  return null;
end;
$$;

create function teviq_billing_private.notify_regional_trial_low_balance()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  tokens_remaining bigint;
begin
  select * into strict trial from teviq_billing_private.regional_trials where id = new.trial_id;
  if new.settled_at >= trial.expires_at or trial.suspended_at is not null then return null; end if;

  select greatest(0, trial.token_cap - coalesce(sum(actual_tokens), 0)) into tokens_remaining
    from teviq_billing_private.regional_trial_holds
    where trial_id = trial.id and settled_at is not null;
  if tokens_remaining::numeric * 5 <= trial.token_cap then
    perform teviq_billing_private.emit_workspace_notification(
      trial.brand_id, 'trial_low_balance', trial.id::text, new.settled_at, tokens_remaining);
  end if;
  return null;
end;
$$;

create trigger regional_trial_lifecycle_notification
  after insert on teviq_billing_private.regional_trials
  for each row execute function teviq_billing_private.notify_regional_trial_lifecycle();

create trigger regional_trial_low_balance_notification
  after update of settled_at on teviq_billing_private.regional_trial_holds
  for each row when (old.settled_at is null and new.settled_at is not null)
  execute function teviq_billing_private.notify_regional_trial_low_balance();

revoke all on function teviq_billing_private.notify_regional_trial_lifecycle(),
  teviq_billing_private.notify_regional_trial_low_balance()
  from public, anon, authenticated, service_role;
