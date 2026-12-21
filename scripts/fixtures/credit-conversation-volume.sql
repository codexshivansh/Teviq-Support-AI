-- Synthetic read workload for the native PostgreSQL credit report benchmark.
-- This models the queried columns and indexes. The lifecycle suite loads the
-- full schema and verifies funding, application authorization and revocation.
create role anon;
create role authenticated;
create role service_role;
create function public.workspace_team_role(actor text,workspace text) returns text language sql stable
  as $$select case when actor='benchmark-owner' and workspace='target' then 'owner' end$$;
create function public.workspace_team_read_allowed(workspace text,actor text,permission text)
  returns boolean language sql stable
  as $$select workspace='target' and actor='benchmark-manager' and permission='analytics.read'$$;

create table billing_subscriptions(brand_id text primary key,plan_version text not null);
insert into billing_subscriptions values ('target','credit-subscription-inr-v1');
create table ai_wallet_reservations(id uuid primary key,brand_id text not null, channel text not null,
  status text not null, actual_tokens integer, included_tokens_used bigint, prepaid_tokens_used bigint,
  chat_operation_id uuid,chat_origin text,purchased_units_reserved bigint,created_at timestamptz not null);
create index ai_wallet_reservations_brand_created_idx on ai_wallet_reservations(brand_id,created_at);
create table ai_usage_events(id uuid primary key, brand_id text not null, channel text not null, status text not null,
  total_tokens integer, usage_day date not null);
create index ai_usage_events_brand_day_idx on ai_usage_events(brand_id,usage_day);
create index ai_usage_events_day_idx on ai_usage_events(usage_day);
create table chat_logs(id uuid primary key,brand_id text not null,channel text not null,customer_id text,
  source text,reply text,created_at timestamptz not null);
create index chat_logs_brand_activity_idx on chat_logs(brand_id, created_at);
create index idx_chat_logs_channel on chat_logs(brand_id,channel,created_at desc);
create index chat_logs_brand_id_idx on chat_logs(brand_id);
create index chat_logs_created_at_idx on chat_logs(created_at);
create function public.format_usage_credits(p_units numeric) returns text language sql immutable strict
  as $$select trim_scale(p_units / 1000)::text$$;
insert into ai_wallet_reservations
select gen_random_uuid(),case when brand=0 then 'target' else 'tenant-'||brand end,
  (array['widget','whatsapp','instagram'])[(n%3)+1],'settled',250,200,50,gen_random_uuid(),'customer',
  case when (brand=0 and ((n-1)/3)%6=0) or (brand>0 and brand%4=0) then 50 end,
  timestamptz '2026-09-01 00:00:00+05:30' + make_interval(days=>n%93,mins=>(n/93)%1440)
from generate_series(1,45000) n cross join generate_series(0,300) brand
where n<=1000 or brand=0;
insert into ai_usage_events
  select id,brand_id,channel,'completed',actual_tokens,(created_at at time zone 'Asia/Kolkata')::date
  from ai_wallet_reservations;
insert into chat_logs
  select chat_operation_id,brand_id,channel,'customer-'||id,'groq','fixture',created_at
  from ai_wallet_reservations where purchased_units_reserved is not null;
insert into chat_logs
  select gen_random_uuid(),'target',(array['widget','whatsapp','instagram'])[(n%3)+1],
    'other-customer-'||(n%15000),case when n%12=0 then 'human_agent' end,
    case when n%12=0 then 'rep' end,
    timestamptz '2026-09-01 00:00:00+05:30' + make_interval(days=>n%93,mins=>(n/93)%1440)
 from generate_series(1,90000) n;
analyze;
