-- Provider checks must carry the observed subscription state. Other operator
-- actions keep this column null; none of these actions change customer access.
alter table public.billing_issue_actions
  add column provider_evidence jsonb;
alter table public.billing_issue_actions
  add constraint billing_issue_provider_evidence_shape check (
    provider_evidence is null or (action = 'provider_checked'
      and provider_evidence ?& array['subscriptionId', 'status', 'checkedAt'])
  );
