-- Require the canonical serialization of an approved HTTPS DNS origin.
-- The trusted issuer handles URL parsing and DNS/installation verification.
create function teviq_billing_private.is_canonical_regional_website_origin(p_origin text)
returns boolean language sql immutable parallel safe set search_path='' as $$
  select case when length(p_origin) between 11 and 267 then coalesce((
    select length(parts[1])<=253
      and (parts[2] is null or parts[2]::integer between 1 and 65535 and parts[2]<>'443')
    from regexp_match(p_origin collate "C",
      '^https://((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::([1-9][0-9]{0,4}))?$'
    ) as parts
  ),false) else false end
$$;

create table teviq_billing_private.regional_website_installations (
  id uuid primary key,
  brand_id text not null references public.brands(id) on delete cascade
);

create index regional_website_installations_brand_idx
  on teviq_billing_private.regional_website_installations(brand_id);

create table teviq_billing_private.regional_website_installation_revisions (
  installation_id uuid not null references teviq_billing_private.regional_website_installations(id) on delete cascade,
  revision integer not null check (revision>0),
  owner_user_id text not null check (length(owner_user_id)>0),
  approved_origin text not null check (teviq_billing_private.is_canonical_regional_website_origin(approved_origin)),
  issuer_id text not null check (issuer_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  review_reference text not null check (review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  reviewed_at timestamptz not null check (isfinite(reviewed_at)),
  revoked_at timestamptz check (isfinite(revoked_at) and revoked_at>=reviewed_at),
  revocation_reference text check (revocation_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  primary key (installation_id,revision),
  check ((revoked_at is null)=(revocation_reference is null))
);
create unique index regional_website_current_install_revision_idx
  on teviq_billing_private.regional_website_installation_revisions(installation_id) where revoked_at is null;

create table teviq_billing_private.regional_website_bootstrap_proofs (
  proof_digest bytea primary key check (octet_length(proof_digest)=32),
  installation_id uuid not null,
  revision integer not null,
  issuer_id text not null,
  issuer_event_id uuid not null,
  session_fingerprint bytea not null check (octet_length(session_fingerprint)=32),
  issued_at timestamptz not null check (isfinite(issued_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at>issued_at
    and expires_at<=issued_at+interval '2 minutes'),
  consumed_at timestamptz check (consumed_at>=issued_at and consumed_at<expires_at),
  foreign key (installation_id,revision)
    references teviq_billing_private.regional_website_installation_revisions(installation_id,revision) on delete cascade,
  unique (issuer_id,issuer_event_id)
);
create index regional_website_bootstrap_proofs_installation_idx
  on teviq_billing_private.regional_website_bootstrap_proofs(installation_id,revision);

alter table teviq_billing_private.regional_website_installations enable row level security;
alter table teviq_billing_private.regional_website_installation_revisions enable row level security;
alter table teviq_billing_private.regional_website_bootstrap_proofs enable row level security;
revoke all on table teviq_billing_private.regional_website_installations,
  teviq_billing_private.regional_website_installation_revisions,teviq_billing_private.regional_website_bootstrap_proofs
from public,anon,authenticated,service_role;

-- Removing an owner retires their installation revisions permanently, including
-- when that same owner later returns to the workspace.
create function teviq_billing_private.retire_regional_website_installations_for_owner_change()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and new.owner_user_id is not distinct from old.owner_user_id then return null; end if;
  update teviq_billing_private.regional_website_installation_revisions revision
    set revoked_at=clock_timestamp(),revocation_reference='workspace_owner_changed'
    from teviq_billing_private.regional_website_installations installation
    where revision.installation_id=installation.id and installation.brand_id=old.brand_id
      and revision.revoked_at is null and revision.owner_user_id=old.owner_user_id;
  return null;
end;
$$;

create trigger retire_regional_website_installations_for_owner_change
after update of owner_user_id or delete on public.client_workspace_owners
for each row execute function teviq_billing_private.retire_regional_website_installations_for_owner_change();

-- Only the private reviewed installation authority may call this operation.
-- review_reference identifies independent evidence of workspace and origin
-- control. The owner, public installation ID and origin are scope inputs.
create function teviq_billing_private.register_reviewed_regional_website_installation(
  p_brand text,p_installation uuid,p_revision integer,p_owner text,p_origin text,p_issuer text,p_review_reference text
) returns text language plpgsql volatile set search_path='' as $$
declare
  installation teviq_billing_private.regional_website_installations%rowtype;
  prior teviq_billing_private.regional_website_installation_revisions%rowtype;
  observed_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_installation is null
    or p_revision is null or p_revision<=0 or p_owner is null
    or not teviq_billing_private.is_canonical_regional_website_origin(p_origin)
    or p_issuer is null or p_issuer !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    or p_review_reference is null or p_review_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
  then return 'installation_unavailable'; end if;
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return 'installation_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=p_owner for share;
  if not found then return 'installation_unavailable'; end if;

  if p_revision=1 then
    insert into teviq_billing_private.regional_website_installations(id,brand_id)
    values (p_installation,p_brand) on conflict do nothing;
  end if;
  select * into installation from teviq_billing_private.regional_website_installations
    where id=p_installation and brand_id=p_brand for update;
  if not found then return 'installation_unavailable'; end if;

  select * into prior from teviq_billing_private.regional_website_installation_revisions
    where installation_id=p_installation order by revision desc limit 1 for update;
  if found and prior.revision=p_revision and prior.revoked_at is null
    and (prior.owner_user_id,prior.approved_origin,prior.issuer_id,prior.review_reference)
      is not distinct from (p_owner,p_origin,p_issuer,p_review_reference)
  then return 'already_registered'; end if;
  if p_revision::bigint<>coalesce(prior.revision,0)::bigint+1 then return 'revision_conflict'; end if;

  observed_at := clock_timestamp();
  if prior.revision is not null and prior.revoked_at is null then
    update teviq_billing_private.regional_website_installation_revisions
      set revoked_at=observed_at,revocation_reference='revision_superseded'
      where installation_id=p_installation and revision=prior.revision;
  end if;
  insert into teviq_billing_private.regional_website_installation_revisions(
    installation_id,revision,owner_user_id,approved_origin,issuer_id,review_reference,reviewed_at
  ) values (p_installation,p_revision,p_owner,p_origin,p_issuer,p_review_reference,observed_at);
  return 'registered';
end;
$$;

create function teviq_billing_private.revoke_regional_website_installation(
  p_brand text,p_installation uuid,p_revision integer,p_owner text,p_reference text
) returns boolean language plpgsql volatile set search_path='' as $$
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_reference is null or p_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
  then return false; end if;
  perform 1 from public.brands where id=p_brand and id<>'teviq' for update;
  if not found then return false; end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=p_owner for share;
  if not found then return false; end if;

  update teviq_billing_private.regional_website_installation_revisions revision
    set revoked_at=clock_timestamp(),revocation_reference=p_reference
    from teviq_billing_private.regional_website_installations installation
    where revision.installation_id=installation.id and installation.brand_id=p_brand
      and installation.id=p_installation and revision.revision=p_revision and revision.revoked_at is null;
  return found;
end;
$$;

-- All checks hold the workspace and live revision through the caller's proof
-- write. A successor workspace owner must register a fresh revision.
create function teviq_billing_private.lock_regional_website_installation(
  p_brand text,p_installation uuid,p_revision integer,p_origin text
) returns text language plpgsql volatile set search_path='' as $$
declare
  issuer text;
  current_owner text;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or not teviq_billing_private.is_canonical_regional_website_origin(p_origin) then return null; end if;
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for share;
  if not found then return null; end if;
  select owner_user_id into current_owner from public.client_workspace_owners where brand_id=p_brand for share;
  if not found then return null; end if;
  select revision.issuer_id into issuer
    from teviq_billing_private.regional_website_installations installation
    join teviq_billing_private.regional_website_installation_revisions revision
      on revision.installation_id=installation.id
    where installation.id=p_installation and installation.brand_id=p_brand
      and revision.revision=p_revision and revision.approved_origin=p_origin and revision.revoked_at is null
      and revision.owner_user_id=current_owner
    for share of installation,revision;
  return issuer;
end;
$$;

-- The caller must authenticate the installed-site issuer independently and
-- supply the verified issuer, event, expiry and intended session fingerprint.
-- This private write does not authenticate an external caller by issuer name.
create function teviq_billing_private.record_verified_regional_website_bootstrap(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_issuer text,p_issuer_event uuid,
  p_issuer_expires_at timestamptz,p_session_fingerprint bytea,p_proof_digest bytea
) returns text language plpgsql volatile set search_path='' as $$
declare
  reviewed_issuer text;
  observed_at timestamptz;
begin
  if p_issuer is null or p_issuer_event is null or p_issuer_expires_at is null or not isfinite(p_issuer_expires_at)
    or octet_length(p_session_fingerprint) is distinct from 32 or octet_length(p_proof_digest) is distinct from 32
  then return 'proof_unavailable'; end if;
  reviewed_issuer := teviq_billing_private.lock_regional_website_installation(p_brand,p_installation,p_revision,p_origin);
  if reviewed_issuer is distinct from p_issuer then return 'proof_unavailable'; end if;
  observed_at := clock_timestamp();
  if observed_at>=p_issuer_expires_at then return 'proof_unavailable'; end if;

  insert into teviq_billing_private.regional_website_bootstrap_proofs(installation_id,revision,
    issuer_id,issuer_event_id,session_fingerprint,proof_digest,issued_at,expires_at)
  values(p_installation,p_revision,p_issuer,p_issuer_event,p_session_fingerprint,p_proof_digest,
    observed_at,least(p_issuer_expires_at,observed_at+interval '2 minutes'))
  on conflict do nothing;
  return case when found then 'recorded' else 'proof_conflict' end;
end;
$$;

-- The future session writer consumes this evidence in the same transaction
-- as binding the verified session. A successful lookup is never reusable.
create function teviq_billing_private.consume_regional_website_bootstrap(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_session_fingerprint bytea,p_proof_digest bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  reviewed_issuer text;
  proof teviq_billing_private.regional_website_bootstrap_proofs%rowtype;
  observed_at timestamptz;
begin
  if octet_length(p_session_fingerprint) is distinct from 32 or octet_length(p_proof_digest) is distinct from 32
  then return null; end if;
  reviewed_issuer := teviq_billing_private.lock_regional_website_installation(p_brand,p_installation,p_revision,p_origin);
  if reviewed_issuer is null then return null; end if;
  select * into proof from teviq_billing_private.regional_website_bootstrap_proofs
    where proof_digest=p_proof_digest and installation_id=p_installation and revision=p_revision
      and issuer_id=reviewed_issuer and session_fingerprint=p_session_fingerprint for update;
  if not found or proof.consumed_at is not null then return null; end if;
  observed_at := clock_timestamp();
  if observed_at>=proof.expires_at then return null; end if;

  update teviq_billing_private.regional_website_bootstrap_proofs set consumed_at=observed_at
    where proof_digest=p_proof_digest;
  return jsonb_build_object('brandId',p_brand,'installationId',p_installation,'revision',p_revision,
    'approvedOrigin',p_origin,'verifiedAt',observed_at);
end;
$$;

revoke all on function teviq_billing_private.is_canonical_regional_website_origin(text),
  teviq_billing_private.retire_regional_website_installations_for_owner_change(),
  teviq_billing_private.register_reviewed_regional_website_installation(text,uuid,integer,text,text,text,text),
  teviq_billing_private.revoke_regional_website_installation(text,uuid,integer,text,text),
  teviq_billing_private.lock_regional_website_installation(text,uuid,integer,text),
  teviq_billing_private.record_verified_regional_website_bootstrap(text,uuid,integer,text,text,uuid,timestamptz,bytea,bytea),
  teviq_billing_private.consume_regional_website_bootstrap(text,uuid,integer,text,bytea,bytea)
from public,anon,authenticated,service_role;
