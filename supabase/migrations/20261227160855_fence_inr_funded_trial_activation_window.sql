-- A new INR v2 mandate-funded trial must have at least 66 hours of usable
-- access before the already agreed first debit. This is an insert-time
-- fence only. It does not reschedule a mandate or change historical trials.
create function teviq_billing_private.fence_inr_funded_trial_activation_window()
returns trigger language plpgsql set search_path='' as $$
declare
  first_debit timestamptz;
  activated_at timestamptz;
begin
  select mandate.first_debit_at into first_debit
    from teviq_billing_private.regional_paid_mandates mandate
    where mandate.provider_subscription_id=new.provider_subscription_id
      and mandate.currency='INR' and mandate.commercial_version='credit-subscription-inr-v2'
      and mandate.first_debit_hours=72;
  if not found then return new; end if;

  activated_at := clock_timestamp();
  if new.expires_at is distinct from first_debit or first_debit-activated_at<interval '66 hours' then
    raise exception using errcode='PT409', message='regional_trial_window_elapsed';
  end if;
  new.starts_at := activated_at;
  return new;
end;
$$;

revoke all on function teviq_billing_private.fence_inr_funded_trial_activation_window()
  from public,anon,authenticated,service_role;

create trigger fence_inr_funded_trial_activation_window
  before insert on teviq_billing_private.regional_trials
  for each row when (new.currency='INR' and new.source='mandate')
  execute function teviq_billing_private.fence_inr_funded_trial_activation_window();
