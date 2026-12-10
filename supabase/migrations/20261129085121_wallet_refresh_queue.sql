begin;

-- Each wallet record holds the private job and public checkpoint in a single
-- compare-and-swap envelope, using the existing runtime-only record API.
create index wallet_refresh_due on agentrail.records
  (namespace, ((case when key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
    then (value::jsonb ->> 'wakeAt')::bigint end)), key)
  where key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$';

create function agentrail.due_wallet_refresh(p_namespace text, p_limit integer)
returns table (wallet text)
language sql security definer set search_path = pg_catalog
as $$
  select substr(r.key, length('wallet-refresh:v1:') + 1)
  from agentrail.records r
  where r.namespace = p_namespace
    and r.key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
    and r.expires_at is null
    and (case when r.key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
      then (r.value::jsonb ->> 'wakeAt')::bigint end) <= floor(extract(epoch from statement_timestamp()) * 1000)::bigint
  order by case when r.key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
    then (r.value::jsonb ->> 'wakeAt')::bigint end, r.key
  limit least(greatest(coalesce(p_limit, 1), 1), 8)
$$;

revoke all on function agentrail.due_wallet_refresh(text, integer) from public;
grant execute on function agentrail.due_wallet_refresh(text, integer) to agentrail_runtime;

commit;
