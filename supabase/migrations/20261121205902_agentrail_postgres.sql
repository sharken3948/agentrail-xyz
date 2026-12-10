begin;

-- Apply as the migration owner. Set the runtime role's password separately.
create role agentrail_runtime nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
create schema agentrail;
revoke all on schema agentrail from public;

create table agentrail.records (
  namespace text not null check (namespace ~ '^[a-z0-9-]{3,40}$'),
  key text not null check (length(key) between 1 and 512 and key not like 'hosted-reports:%'),
  value text not null,
  expires_at timestamptz,
  primary key (namespace, key)
);
create index records_expiry on agentrail.records (namespace, expires_at, key) where expires_at is not null;

create table agentrail.report_policy (
  namespace text primary key check (namespace ~ '^[a-z0-9-]{3,40}$'),
  generation_open boolean not null default false,
  report_count integer not null default 0 check (report_count between 0 and 10000),
  envelope_bytes bigint not null default 0 check (envelope_bytes between 0 and 536870912)
);
create table agentrail.reports (
  namespace text not null references agentrail.report_policy(namespace) on delete restrict,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  envelope text not null check (octet_length(envelope) between 1 and 131072),
  primary key (namespace, digest)
);

alter table agentrail.records enable row level security;
alter table agentrail.report_policy enable row level security;
alter table agentrail.reports enable row level security;

-- The runtime can execute only these routines. The owner holds the table
-- privileges. A fixed search path and qualified object names constrain them.
create function agentrail.read_record(p_namespace text, p_key text)
returns table (time_ms double precision, value text)
language sql security definer set search_path = pg_catalog
as $$
  with boundary as (select statement_timestamp() as now)
  select floor(extract(epoch from boundary.now) * 1000)::double precision,
    case
      when p_key = 'hosted-reports:control' then (
        select case when p.generation_open then 'open' else 'paused' end
        from agentrail.report_policy p where p.namespace = p_namespace
      )
      when left(p_key, 20) = 'hosted-reports:blob:' then (
        select r.envelope from agentrail.reports r
        where r.namespace = p_namespace and r.digest = substr(p_key, 21)
      )
      else (
        select r.value from agentrail.records r
        where r.namespace = p_namespace and r.key = p_key
          and (r.expires_at is null or r.expires_at > boundary.now)
      )
    end
  from boundary
$$;

create function agentrail.swap_record(
  p_namespace text, p_key text, p_expected text, p_value text, p_ttl_ms bigint, p_before_ms bigint
) returns boolean
language plpgsql security definer set search_path = pg_catalog
set lock_timeout = '750ms'
as $$
declare
  current_value text;
  now_at_lock timestamptz;
begin
  if p_namespace is null or p_namespace !~ '^[a-z0-9-]{3,40}$' or p_key is null
    or length(p_key) not between 1 and 512 or p_key like 'hosted-reports:%'
    or (p_ttl_ms is not null and p_ttl_ms <= 0) then
    raise exception 'Invalid Agentrail storage operation';
  end if;

  -- A row lock alone cannot serialize concurrent inserts for an absent key.
  perform pg_advisory_xact_lock(hashtextextended(p_namespace || ':' || p_key, 0));
  perform 1 from agentrail.records r where r.namespace = p_namespace and r.key = p_key for update;
  now_at_lock := clock_timestamp();
  if p_before_ms is not null and floor(extract(epoch from now_at_lock) * 1000) >= p_before_ms then
    return false;
  end if;
  select r.value into current_value from agentrail.records r
    where r.namespace = p_namespace and r.key = p_key
    and (r.expires_at is null or r.expires_at > now_at_lock);
  if current_value is distinct from p_expected then
    return false;
  end if;

  if p_value is null then
    delete from agentrail.records r where r.namespace = p_namespace and r.key = p_key;
  else
    insert into agentrail.records (namespace, key, value, expires_at)
      values (p_namespace, p_key, p_value, now_at_lock + p_ttl_ms * interval '1 millisecond')
      on conflict (namespace, key) do update set value = excluded.value, expires_at = excluded.expires_at;
  end if;

  -- Reclaim transient state during ordinary writes with bounded, nonblocking work.
  delete from agentrail.records r
    where r.namespace = p_namespace and r.key in (
      select candidate.key from agentrail.records candidate
        where candidate.namespace = p_namespace and candidate.key <> p_key and candidate.expires_at <= now_at_lock
        order by candidate.expires_at, candidate.key limit 16 for update skip locked
    ) and r.expires_at <= now_at_lock;
  return true;
end
$$;

create function agentrail.put_report(
  p_namespace text, p_digest text, p_envelope text, p_max_count integer, p_max_bytes bigint
) returns text
language plpgsql security definer set search_path = pg_catalog
set lock_timeout = '750ms'
as $$
declare
  policy agentrail.report_policy%rowtype;
  size integer := octet_length(p_envelope);
begin
  if p_max_count is null or p_max_count not between 1 and 10000
    or p_max_bytes is null or p_max_bytes not between 1 and 536870912 then
    raise exception 'Invalid Agentrail report budget';
  end if;
  select * into policy from agentrail.report_policy p where p.namespace = p_namespace for update;
  if policy.generation_open is distinct from true then return 'paused'; end if;
  if exists (select 1 from agentrail.reports r where r.namespace = p_namespace and r.digest = p_digest) then
    return 'exists';
  end if;
  if policy.report_count >= p_max_count or policy.envelope_bytes + size > p_max_bytes then return 'full'; end if;
  insert into agentrail.reports (namespace, digest, envelope) values (p_namespace, p_digest, p_envelope);
  update agentrail.report_policy p set report_count = policy.report_count + 1, envelope_bytes = policy.envelope_bytes + size
    where p.namespace = p_namespace;
  return 'saved';
end
$$;

revoke all on all tables in schema agentrail from public, agentrail_runtime;
revoke all on all functions in schema agentrail from public;
grant usage on schema agentrail to agentrail_runtime;
grant execute on function agentrail.read_record(text, text),
  agentrail.swap_record(text, text, text, text, bigint, bigint),
  agentrail.put_report(text, text, text, integer, bigint) to agentrail_runtime;

commit;
