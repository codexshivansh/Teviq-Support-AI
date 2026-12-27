\set ON_ERROR_STOP on
-- Run only after verifying the isolated project's administrative connection.
-- Inputs are non-secret: UTC run date, action, UTC expiry, and synthetic Auth subject.
select :'run_date' ~ '^\d{4}-\d{2}-\d{2}$'
  and current_database() = 'postgres' as valid_run,
  'teviq_backup_' || replace(:'run_date','-','') as backup_role,
  'teviq_backup_knowledge_read_' || replace(:'run_date','-','') as backup_policy,
  :'action' = 'provision' as provision, :'action' = 'enable' as enable,
  :'action' = 'revoke' as revoke \gset
\if :valid_run
\else
  select 'invalid backup run'::integer;
\endif

\if :provision
  begin;
  lock table storage.objects in share row exclusive mode;
  select set_config('teviq_backup.day', :'run_date', true) as staged_day,
    set_config('teviq_backup.expiry', :'expires_at', true) as staged_expiry,
    set_config('teviq_backup.subject', :'storage_subject', true) as staged_subject \gset
  do $check$
  begin
    if (clock_timestamp() at time zone 'UTC')::date <> current_setting('teviq_backup.day')::date
      or (current_setting('teviq_backup.expiry')::timestamptz at time zone 'UTC')::date <> current_setting('teviq_backup.day')::date
      or current_setting('teviq_backup.expiry')::timestamptz <= clock_timestamp()
      or current_setting('teviq_backup.expiry')::timestamptz > clock_timestamp() + interval '90 minutes'
      or not exists (select 1 from auth.users where id = current_setting('teviq_backup.subject')::uuid)
      or not exists (select 1 from pg_class where oid='storage.objects'::regclass and relrowsecurity)
      or not exists (select 1 from storage.buckets where id='knowledge-documents' and not public)
      or exists (select 1 from pg_policies where schemaname='storage' and tablename='objects'
        and roles && array['public','authenticated','anon']::name[])
    then raise exception 'Backup source, expiry, identity, or existing Storage policy needs review'; end if;
  end $check$;

  select format('create role %I nologin noinherit nosuperuser nocreatedb nocreaterole noreplication bypassrls valid until %L',
    :'backup_role', :'expires_at') \gexec
  alter role :"backup_role" set default_transaction_read_only = on;
  alter role :"backup_role" set statement_timeout = '15min';
  alter role :"backup_role" set idle_session_timeout = '1min';
  comment on role :"backup_role" is 'Supervised Teviq isolated staging backup';
  grant connect on database postgres to :"backup_role";
  grant usage on schema public, teviq_billing_private, supabase_migrations, storage to :"backup_role";
  select format('grant select on table %I.%I to %I', n.nspname, c.relname, :'backup_role')
  from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','teviq_billing_private','supabase_migrations') and c.relkind in ('r','p') \gexec
  grant select on all sequences in schema public, teviq_billing_private, supabase_migrations to :"backup_role";
  grant select (id, public) on storage.buckets to :"backup_role";
  grant select (bucket_id, name, id, updated_at, version, metadata) on storage.objects to :"backup_role";

  select format('create policy %I on storage.objects for select to authenticated using
    (bucket_id = %L and (select auth.uid()) = %L::uuid and statement_timestamp() < %L::timestamptz)',
    :'backup_policy', 'knowledge-documents', :'storage_subject', :'expires_at') \gexec
  comment on policy :"backup_policy" on storage.objects is 'Supervised Teviq isolated staging backup';
  commit;
\elif :enable
  begin;
  select set_config('teviq_backup.role', :'backup_role', true);
  do $check$
  declare
    backup_role oid;
  begin
    select oid into backup_role from pg_roles
      where rolname=current_setting('teviq_backup.role') and not rolcanlogin and rolbypassrls
        and not (rolsuper or rolcreaterole or rolcreatedb or rolinherit or rolreplication)
        and shobj_description(oid,'pg_authid') = 'Supervised Teviq isolated staging backup'
        and rolvaliduntil > clock_timestamp() and rolvaliduntil <= clock_timestamp() + interval '90 minutes'
        and (rolvaliduntil at time zone 'UTC')::date = (clock_timestamp() at time zone 'UTC')::date;
    if backup_role is null or has_database_privilege(backup_role,current_database(),'CREATE') or exists (
      select 1 from pg_namespace n where n.nspname not like 'pg_temp_%'
        and has_schema_privilege(backup_role,n.oid,'CREATE')
    ) or exists (
      select 1 from pg_auth_members where member=backup_role
    ) or exists (
      select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'
        and c.relkind in ('r','p','v','m','f') and has_schema_privilege(backup_role,n.oid,'usage')
        and (has_table_privilege(backup_role,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          or has_any_column_privilege(backup_role,c.oid,'INSERT,UPDATE,REFERENCES')
          or (not (n.nspname in ('public','teviq_billing_private','supabase_migrations') and c.relkind in ('r','p'))
            and not (n.nspname='storage' and c.relname in ('buckets','objects'))
            and has_any_column_privilege(backup_role,c.oid,'SELECT'))
          or (n.nspname='storage' and c.relname in ('buckets','objects')
            and (has_table_privilege(backup_role,c.oid,'SELECT') or exists (
              select 1 from pg_attribute a
              where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
                and not ((c.relname='buckets' and a.attname in ('id','public'))
                  or (c.relname='objects' and a.attname in ('bucket_id','name','id','updated_at','version','metadata')))
                and has_column_privilege(backup_role,c.oid,a.attnum,'SELECT')))))
    ) or exists (
      select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.relkind='S' and has_schema_privilege(backup_role,n.oid,'usage')
        and (has_sequence_privilege(backup_role,c.oid,'UPDATE,USAGE')
          or (n.nspname not in ('public','teviq_billing_private','supabase_migrations')
            and n.nspname not in ('pg_catalog','information_schema')
            and has_sequence_privilege(backup_role,c.oid,'SELECT')))
    ) or exists (
      select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where p.prosecdef and n.nspname not in ('pg_catalog','information_schema')
        and has_schema_privilege(backup_role,n.oid,'usage') and has_function_privilege(backup_role,p.oid,'execute')
    ) then raise exception 'Backup role has missing or unexpected effective grants'; end if;
  end $check$;
  alter role :"backup_role" login;
  commit;
\elif :revoke
  select (to_regrole(:'backup_role') is null or
    shobj_description(to_regrole(:'backup_role'),'pg_authid') is not distinct from 'Supervised Teviq isolated staging backup')
    and not exists (select from pg_policy where polrelid='storage.objects'::regclass and polname=:'backup_policy'
      and obj_description(oid,'pg_policy') is distinct from 'Supervised Teviq isolated staging backup') as owned_run \gset
  \if :owned_run
  \else
    select 'refusing cleanup of unrecognized access'::integer;
  \endif
  select to_regrole(:'backup_role') is not null as role_exists \gset
  \if :role_exists
    alter role :"backup_role" nologin;
    select pg_terminate_backend(pid, 5000) from pg_stat_activity
      where usename=:'backup_role' and pid<>pg_backend_pid();
  \endif
  drop policy if exists :"backup_policy" on storage.objects;
  \if :role_exists
    -- This disposable role must own no objects and have no other grants.
    begin;
    revoke connect on database postgres from :"backup_role";
    revoke usage on schema public, teviq_billing_private, supabase_migrations, storage from :"backup_role";
    revoke select on all tables in schema public, teviq_billing_private, supabase_migrations from :"backup_role";
    revoke select on all sequences in schema public, teviq_billing_private, supabase_migrations from :"backup_role";
    revoke select (id, public) on storage.buckets from :"backup_role";
    revoke select (bucket_id, name, id, updated_at, version, metadata) on storage.objects from :"backup_role";
    drop role :"backup_role";
    commit;
  \endif
  select to_regrole(:'backup_role') is null as role_removed,
    not exists(select from pg_policies where schemaname='storage' and tablename='objects'
      and policyname=:'backup_policy') as policy_removed;
\else
  select 'unknown backup access action'::integer;
\endif
