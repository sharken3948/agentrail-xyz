begin;

create index wallet_refresh_outstanding_refunds on agentrail.records (namespace, key)
where key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$' and expires_at is null
  and (case when key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
    then (value::jsonb ->> 'refundsOutstanding')::integer end) > 0;

-- The worker/operator gets wallet locators only through the existing private runtime role.
create function agentrail.wallet_refresh_refund_wallets(p_namespace text, p_limit integer)
returns table (wallet text)
language sql security definer set search_path = pg_catalog
as $$
  select substr(r.key, length('wallet-refresh:v1:') + 1)
  from agentrail.records r
  where r.namespace = p_namespace
    and r.key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
    and r.expires_at is null
    and (case when r.key ~ '^wallet-refresh:v1:0x[0-9a-f]{40}$'
      then (r.value::jsonb ->> 'refundsOutstanding')::integer end) > 0
  order by r.key
  limit least(greatest(coalesce(p_limit, 1), 1), 87)
$$;

revoke all on function agentrail.wallet_refresh_refund_wallets(text, integer) from public;
grant execute on function agentrail.wallet_refresh_refund_wallets(text, integer) to agentrail_runtime;

commit;
