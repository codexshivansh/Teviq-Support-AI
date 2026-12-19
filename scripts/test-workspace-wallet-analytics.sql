begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('wallet-report-a', 'Wallet report A', 'fashion', 'English', true),
       ('wallet-report-b', 'Wallet report B', 'fashion', 'English', true);

insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('wallet-report-owner', 'wallet-report-a', 'wallet-report-payer'),
       ('wallet-report-other', 'wallet-report-b', 'wallet-report-other');

insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('wallet-report-a', 'wallet-report-admin', 'admin', 'active');

insert into public.billing_subscriptions (id, brand_id, owner_user_id, plan_version,
  provider_plan_id, amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version)
values ('f1c45d93-8913-4300-a9b1-9404709d97bc', 'wallet-report-a', 'wallet-report-payer',
  'starter-test-v1', 'fixture', 99900, 'INR', '["widget"]', 30, 30000, 'fixture');

insert into public.ai_usage_cycles (id, brand_id, period_start, period_end, included_allowance)
values ('04dfaaf8-dd5c-4f32-a9a0-7946ae254bbb', 'wallet-report-a', '2026-12-01', '2027-01-01', 1000000),
       ('12a9182a-14c5-432c-8db8-4e94fccb6002', 'wallet-report-b', '2026-12-01', '2027-01-01', 1000000);

insert into public.ai_usage_events (id, brand_id, usage_day, channel, model, status, reserved_tokens, total_tokens)
values ('77211fda-c370-4577-8494-b0df2485eab1', 'wallet-report-a', '2026-12-06', 'widget', 'fixture', 'completed', 80, 80),
       ('77211fda-c370-4577-8494-b0df2485eab2', 'wallet-report-a', '2026-12-06', 'whatsapp', 'fixture', 'completed', 120, 120),
       ('77211fda-c370-4577-8494-b0df2485eab3', 'wallet-report-a', '2026-12-07', 'instagram', 'fixture', 'completed', 60, 60),
       ('77211fda-c370-4577-8494-b0df2485eab4', 'wallet-report-a', '2026-12-08', 'widget', 'fixture', 'unknown', 100, null),
       ('77211fda-c370-4577-8494-b0df2485eab5', 'wallet-report-b', '2026-12-06', 'widget', 'fixture', 'completed', 99999, 99999),
       ('77211fda-c370-4577-8494-b0df2485eab6', 'wallet-report-a', '2026-12-07', 'legacy-channel', 'fixture', 'completed', 10, 10),
       ('77211fda-c370-4577-8494-b0df2485eab7', 'wallet-report-a', '2026-12-05', 'widget', 'fixture', 'completed', 999, 999);

insert into public.ai_wallet_reservations (id, brand_id, cycle_id, channel, model, max_tokens, included_reserved,
  credit_reserved_subpaise, rate_subpaise_per_million, status, actual_tokens, settled_at,
  included_tokens_used, prepaid_tokens_used, credit_spent_subpaise)
values ('77211fda-c370-4577-8494-b0df2485eab1', 'wallet-report-a', '04dfaaf8-dd5c-4f32-a9a0-7946ae254bbb',
        'widget', 'fixture', 80, 80, 0, 199000000, 'settled', 80, now(), 80, 0, 0),
       ('77211fda-c370-4577-8494-b0df2485eab2', 'wallet-report-a', '04dfaaf8-dd5c-4f32-a9a0-7946ae254bbb',
        'whatsapp', 'fixture', 120, 50, 9007199254740993, 199000000, 'settled', 120, now(), 50, 70, 9007199254740993),
       ('77211fda-c370-4577-8494-b0df2485eab3', 'wallet-report-a', '04dfaaf8-dd5c-4f32-a9a0-7946ae254bbb',
        'instagram', 'fixture', 60, 60, 0, 199000000, 'settled', 60, now(), null, null, null),
       ('77211fda-c370-4577-8494-b0df2485eab6', 'wallet-report-b', '12a9182a-14c5-432c-8db8-4e94fccb6002',
        'widget', 'fixture', 10, 0, 1990, 199000000, 'settled', 10, now(), 0, 10, 1990);

set local role service_role;
do $$
declare
  expected jsonb := '{
    "from":"2026-12-06","to":"2026-12-08","totalTokens":"270","completedRequests":4,"pendingRequests":1,
    "funding":{"includedTokens":"130","prepaidTokens":"70","unclassifiedTokens":"70","creditSpentSubpaise":"9007199254740993"},
    "channels":{"widget":"80","whatsapp":"120","instagram":"60","unattributed":"10"},
    "daily":[{"day":"2026-12-06","tokens":"200"},{"day":"2026-12-07","tokens":"70"}]
  }';
  report jsonb;
begin
  report := public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',true);
  if report is distinct from expected
     or public.read_wallet_usage_analytics('wallet-report-a','wallet-report-payer','2026-12-06','2026-12-08',false)
          is distinct from expected then
    raise exception 'Exact funding report mismatch: %', report;
  end if;

  if public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',false) is not null
     or public.read_wallet_usage_analytics('wallet-report-a','wallet-report-payer','2026-12-06','2026-12-08',true) is not null
     or public.read_wallet_usage_analytics('wallet-report-a','wallet-report-admin','2026-12-06','2026-12-08',true) is not null
     or public.read_wallet_usage_analytics('wallet-report-a','wallet-report-other','2026-12-06','2026-12-08',true) is not null
     or public.read_wallet_usage_analytics('wallet-report-b','wallet-report-other','2026-12-06','2026-12-08',true) is not null
     or public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',null) is not null then
    raise exception 'Wallet report allowed an ineligible role, tenant or subscription';
  end if;

  report := public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-08','2026-12-08',true);
  if report->>'totalTokens' is distinct from '0' or report->'daily' is distinct from '[]'::jsonb
     or report->>'pendingRequests' is distinct from '1' then
    raise exception 'Pending-only day was reported as completed usage';
  end if;
  report := public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-01-01','2026-04-03',true);
  if report->>'completedRequests' is distinct from '0' or report->>'pendingRequests' is distinct from '0'
     or report->'funding'->>'creditSpentSubpaise' is distinct from '0' or report->'daily' is distinct from '[]'::jsonb then
    raise exception 'Empty date window did not preserve the response shape';
  end if;

  begin
    perform public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-01-01','2026-04-04',true);
    raise exception 'Oversized wallet report window was accepted';
  exception when raise_exception then
    if sqlerrm <> 'invalid_date_range' then raise; end if;
  end;
end;
$$;

reset role;
update public.ai_usage_events set total_tokens=119 where id='77211fda-c370-4577-8494-b0df2485eab2';
do $$
begin
  begin
    perform public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',true);
    raise exception 'Inconsistent settlement evidence was included';
  exception when raise_exception then
    if sqlerrm <> 'inconsistent_funded_usage' then raise; end if;
  end;
end;
$$;
update public.ai_usage_events set total_tokens=120 where id='77211fda-c370-4577-8494-b0df2485eab2';
update public.ai_usage_events set total_tokens=null where id='77211fda-c370-4577-8494-b0df2485eab1';
do $$
begin
  begin
    perform public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',true);
    raise exception 'Invalid completed usage was reported';
  exception when raise_exception then
    if sqlerrm <> 'invalid_usage_record' then raise; end if;
  end;

  if has_function_privilege('anon', 'public.read_wallet_usage_analytics(text,text,date,date,boolean)', 'execute')
     or has_function_privilege('authenticated', 'public.read_wallet_usage_analytics(text,text,date,date,boolean)', 'execute')
     or not has_function_privilege('service_role', 'public.read_wallet_usage_analytics(text,text,date,date,boolean)', 'execute') then
    raise exception 'Wallet report execute privileges are incorrect';
  end if;
end;
$$;

update public.brands set is_active=false where id='wallet-report-a';
do $$
begin
  if public.read_wallet_usage_analytics('wallet-report-a','wallet-report-owner','2026-12-06','2026-12-08',true) is not null then
    raise exception 'Inactive workspace retained wallet report access';
  end if;
end;
$$;

rollback;
