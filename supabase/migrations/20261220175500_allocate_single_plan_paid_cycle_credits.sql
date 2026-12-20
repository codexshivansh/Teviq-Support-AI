-- Allocate the new offer through the existing payment-bound cycle mechanism.
-- The new trial allowance requires a separate approved configuration.
create or replace function public.subscription_token_allowance(p_plan text,p_trial boolean)
returns bigint language sql immutable strict set search_path = '' as $$
  select case p_plan
    when 'starter-test-v1' then case when p_trial then 100000 else 1000000 end
    when 'standard-test-v1' then case when p_trial then 300000 else 3000000 end
    when 'growth-test-v1' then case when p_trial then 600000 else 6000000 end
    when 'credit-subscription-inr-v1' then case when not p_trial then 1000000 end
  end;
$$;
