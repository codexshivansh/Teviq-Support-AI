alter table public.billing_issue_actions
  drop constraint billing_issue_actions_reason_check;
alter table public.billing_issue_actions
  add constraint billing_issue_actions_reason_check check (reason in (
    'manual_payment_review', 'cancellation_unconfirmed',
    'trial_ended_without_verified_paid_period',
    'paid_period_ended_without_verified_renewal',
    'authorization_deadline_approaching',
    'authorization_window_missed',
    'mandate_completed_before_paid_access_end',
    'renewal_mandate_halted',
    'renewal_payment_pending'
  ));
