#!/usr/bin/env bash
set -euo pipefail

root=$(mktemp -d)
export PGHOST="$root" PGPORT=55439 PGDATABASE=postgres
unset PGUSER PGPASSWORD PGSERVICE PGHOSTADDR PGOPTIONS DATABASE_URL
cleanup() {
  pg_ctl -D "$root/db" -m immediate stop >/dev/null 2>&1 || true
  python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$root"
}
trap cleanup EXIT
initdb -D "$root/db" -A trust --no-locale >/dev/null
pg_ctl -D "$root/db" -l "$root/server.log" -o "-c listen_addresses='' -c unix_socket_directories='$root' -p $PGPORT" start >/dev/null
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
create role anon;
create role authenticated;
create role fixture_member login;
create schema auth;
create schema storage;
create schema teviq_billing_private;
create schema supabase_migrations;
create table auth.users(id uuid primary key);
insert into auth.users values ('00000000-0000-4000-8000-000000000001');
create function auth.uid() returns uuid language sql stable as
  $$select nullif(current_setting('fixture.sub',true),'')::uuid$$;
create table storage.buckets(id text, public boolean);
insert into storage.buckets values ('knowledge-documents',false), ('unrelated',false);
create table storage.objects(bucket_id text, name text, id int, updated_at timestamptz,
  version text, metadata jsonb, secret_fixture text);
insert into storage.objects(bucket_id,name) values ('knowledge-documents','original'), ('unrelated','other');
alter table storage.objects enable row level security;
grant usage on schema storage,auth to anon,authenticated;
grant select,insert,update,delete on storage.objects to anon,authenticated;
create table public.backup_fixture(id serial, body text);
alter table public.backup_fixture enable row level security;
insert into public.backup_fixture(body) values('synthetic');
create table teviq_billing_private.billing_fixture(balance integer);
insert into teviq_billing_private.billing_fixture values(1234);
create table supabase_migrations.schema_migrations(version text);
insert into supabase_migrations.schema_migrations values('fixture');
SQL

day=$(date -u +%F)
role="teviq_backup_${day//-/}"
policy="teviq_backup_knowledge_read_${day//-/}"
expires=$(python3 -c 'from datetime import datetime,timedelta,timezone; now=datetime.now(timezone.utc); print(min(now+timedelta(minutes=30),now.replace(hour=23,minute=59,second=59,microsecond=0)).isoformat())')
access() {
  psql -Xq -v ON_ERROR_STOP=1 -v "run_date=$day" -v "action=$1" -v "expires_at=$expires" \
    -v storage_subject=00000000-0000-4000-8000-000000000001 -f scripts/staging-backup-access.sql
}
deny() {
  if "$@" >/dev/null 2>&1; then
    printf '%s\n' 'Unexpectedly authorized synthetic action'
    exit 1
  fi
}
access provision >/dev/null
deny psql -XAt -U "$role" -c 'select 1'
psql -Xq -v ON_ERROR_STOP=1 -c "grant update on public.backup_fixture to public"
deny access enable
psql -Xq -v ON_ERROR_STOP=1 -c "revoke update on public.backup_fixture from public"
psql -Xq -v ON_ERROR_STOP=1 -c "grant select (secret_fixture) on storage.objects to public"
deny access enable
psql -Xq -v ON_ERROR_STOP=1 -c "revoke select (secret_fixture) on storage.objects from public"
access enable >/dev/null
[[ $(psql -XAt -U "$role" -c 'select count(*) from public.backup_fixture') == 1 ]]
deny psql -XAt -v ON_ERROR_STOP=1 -U "$role" -c 'select secret_fixture from storage.objects'
deny psql -XAt -v ON_ERROR_STOP=1 -U "$role" -c 'select * from auth.users'
deny psql -XAt -v ON_ERROR_STOP=1 -U "$role" -c 'set default_transaction_read_only=off; update public.backup_fixture set body=null'
as_storage() {
  psql -XqAt -v ON_ERROR_STOP=1 -c "set role authenticated; set fixture.sub='$1'; $2"
}
qa=00000000-0000-4000-8000-000000000001
[[ $(as_storage "$qa" 'select name from storage.objects') == original ]]
[[ $(as_storage '00000000-0000-4000-8000-000000000002' 'select count(*) from storage.objects') == 0 ]]
deny as_storage "$qa" "insert into storage.objects(bucket_id,name) values ('knowledge-documents','write')"
[[ $(as_storage "$qa" "with x as(update storage.objects set name='no' returning 1) select count(*) from x") == 0 ]]
[[ $(as_storage "$qa" 'with x as(delete from storage.objects returning 1) select count(*) from x') == 0 ]]

psql -Xq -v ON_ERROR_STOP=1 -c "alter role $role nobypassrls"
deny pg_dump -U "$role" -Fc -n public -f "$root/rls-denied.dump"
psql -Xq -v ON_ERROR_STOP=1 -c "alter role $role bypassrls"
pg_dump -U "$role" --no-owner --no-acl -Fc -n public -n teviq_billing_private -n supabase_migrations -f "$root/native.dump"
createdb restore_fixture
psql -Xq -d restore_fixture -v ON_ERROR_STOP=1 -c 'drop schema public; alter default privileges revoke execute on functions from public'
pg_restore --exit-on-error --single-transaction --no-owner --no-acl -d restore_fixture "$root/native.dump"
[[ $(psql -XAt -d restore_fixture -c 'select balance from teviq_billing_private.billing_fixture') == 1234 ]]
[[ $(psql -XAt -d restore_fixture -c 'select version from supabase_migrations.schema_migrations') == fixture ]]

psql -Xq -v ON_ERROR_STOP=1 -c "alter policy $policy on storage.objects using (
  bucket_id='knowledge-documents' and auth.uid()='$qa' and statement_timestamp() < now()-interval '1 second')"
[[ $(as_storage "$qa" 'select count(*) from storage.objects') == 0 ]]
PGAPPNAME=backup_fixture_active psql -Xq -U "$role" -c 'select pg_sleep(30)' >/dev/null 2>&1 &
active_pid=$!
for attempt in {1..30}; do
  if [[ $(psql -XAt -c "select count(*) from pg_stat_activity where application_name='backup_fixture_active' and state='active'") == 1 ]]; then
    break
  fi
  sleep .1
done
[[ $(psql -XAt -c "select count(*) from pg_stat_activity where application_name='backup_fixture_active' and state='active'") == 1 ]]
access revoke >/dev/null
deny wait "$active_pid"
deny psql -XAt -U "$role" -c 'select 1'
[[ $(as_storage "$qa" 'select count(*) from storage.objects') == 0 ]]
[[ $(psql -XAt -c "select to_regrole('$role') is null") == t ]]
printf '%s\n' 'Synthetic native PostgreSQL provision, isolation, dump, restore and revocation passed.'
