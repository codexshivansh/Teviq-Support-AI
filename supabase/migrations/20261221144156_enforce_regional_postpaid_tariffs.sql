-- The journal accepts only the approved regional tariff snapshots for new
-- consent, authorization or exposure. Historical holds can still settle or
-- release and historical consents can still be revoked.
create function teviq_billing_private.enforce_regional_postpaid_tariff()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.reserved_tokens <= old.reserved_tokens
    and new.verified_at is not distinct from old.verified_at then
    return new;
  end if;

  if (new.currency, new.rate_version, new.rate_amount_minor, new.rate_token_quantity) not in (
    ('INR', 'credit-recharge-inr-v2', 20000::bigint, 1000000::bigint),
    ('USD', 'credit-recharge-usd-v1', 399::bigint, 1000000::bigint)
  ) then
    raise exception using errcode = '23514', message = 'postpaid_tariff_unavailable';
  end if;

  return new;
end;
$$;

revoke all on function teviq_billing_private.enforce_regional_postpaid_tariff()
  from public, anon, authenticated, service_role;

create trigger enforce_regional_postpaid_tariff
  before insert or update of reserved_tokens, verified_at on public.ai_postpaid_consents
  for each row execute function teviq_billing_private.enforce_regional_postpaid_tariff();
