-- 0012_forecast_storage.sql   (LEVEL 3, phase 2)
-- Saved forecast runs so accuracy can be measured against what actually sold. Runs are append-only: a later run
-- never overwrites an earlier one. Each run records its data period and calculation version (reproducible).

create table forecast_runs (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references shops(id) on delete restrict,
  idempotency_key uuid not null,
  as_of           date not null,                         -- the day the forecast was made (history ends the day before)
  data_from       date,
  data_to         date,
  calc_version    text not null,
  readiness_cap   text not null check (readiness_cap in ('none', 'low', 'medium', 'high')),
  notes           text,
  created_by      uuid default auth.uid() references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (id, shop_id),
  unique (shop_id, idempotency_key)
);

create table forecast_items (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null,
  run_id        uuid not null,
  product_id    uuid not null,
  forecast_date date not null,
  expected      numeric(10,2) not null check (expected >= 0),
  low           numeric(10,2) not null check (low >= 0),
  high          numeric(10,2) not null check (high >= 0),
  method        text not null check (method in ('baseline', 'weighted_ma', 'ets_weekday')),
  confidence    text not null check (confidence in ('low', 'medium', 'high')),
  observed_days integer not null check (observed_days >= 0),
  censored_days integer not null check (censored_days >= 0),
  foreign key (run_id, shop_id)     references forecast_runs(id, shop_id),
  foreign key (product_id, shop_id) references products(id, shop_id),
  unique (run_id, product_id, forecast_date),
  check (low <= expected and expected <= high)
);
create index forecast_items_lookup_idx on forecast_items (shop_id, product_id, forecast_date);

create trigger forecast_runs_append_only  before update or delete on forecast_runs  for each row execute function forbid_append_only_change();
create trigger forecast_items_append_only before update or delete on forecast_items for each row execute function forbid_append_only_change();

alter table forecast_runs  enable row level security;
alter table forecast_items enable row level security;
create policy forecast_runs_select  on forecast_runs  for select to authenticated using (is_shop_member(shop_id));
create policy forecast_items_select on forecast_items for select to authenticated using (is_shop_member(shop_id));
revoke all on forecast_runs, forecast_items from anon;
revoke insert, update, delete, truncate, references, trigger on forecast_runs, forecast_items from authenticated;

-- p_items: [{product_id, forecast_date, expected, low, high, method, confidence, observed_days, censored_days}]
create function save_forecast_run(
  p_shop_id uuid, p_idempotency_key uuid, p_as_of date, p_data_from date, p_data_to date,
  p_calc_version text, p_cap text, p_notes text, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_run uuid; v_n integer; v_products integer;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null or p_as_of is null or nullif(btrim(p_calc_version), '') is null then
    raise exception 'idempotency key, as-of date and calculation version are required' using errcode = '22023';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 20000 then
    raise exception 'a forecast run needs 1 to 20000 items' using errcode = '22023';
  end if;

  insert into forecast_runs (shop_id, idempotency_key, as_of, data_from, data_to, calc_version, readiness_cap, notes)
  values (p_shop_id, p_idempotency_key, p_as_of, p_data_from, p_data_to, btrim(p_calc_version), p_cap, nullif(btrim(p_notes), ''))
  on conflict (shop_id, idempotency_key) do nothing returning id into v_run;
  if v_run is null then
    select id into v_run from forecast_runs where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
    return jsonb_build_object('duplicate', true, 'run_id', v_run);
  end if;

  begin
    insert into forecast_items (shop_id, run_id, product_id, forecast_date, expected, low, high, method, confidence, observed_days, censored_days)
    select p_shop_id, v_run, r.product_id, r.forecast_date, r.expected, r.low, r.high, r.method, r.confidence, r.observed_days, r.censored_days
    from jsonb_to_recordset(p_items) as r(product_id uuid, forecast_date date, expected numeric, low numeric, high numeric,
                                         method text, confidence text, observed_days integer, censored_days integer);
  exception when others then
    raise exception 'forecast items rejected: %', sqlerrm using errcode = '22023';
  end;
  get diagnostics v_n = row_count;
  select count(distinct product_id) into v_products from forecast_items where run_id = v_run;
  return jsonb_build_object('duplicate', false, 'run_id', v_run, 'items', v_n, 'products', v_products);
end $$;
revoke execute on function save_forecast_run(uuid, uuid, date, date, date, text, text, text, jsonb) from public, anon;
grant  execute on function save_forecast_run(uuid, uuid, date, date, date, text, text, text, jsonb) to authenticated;

-- For every (product, day): the MOST RECENT forecast made before that day, beside what actually sold.
-- Days that ended with no stock are not removed here; the page labels that limitation.
create view forecast_vs_actual with (security_invoker = true) as
select distinct on (f.shop_id, f.product_id, f.forecast_date)
  f.shop_id, f.product_id, f.forecast_date, f.expected, f.low, f.high, f.confidence, f.method,
  coalesce(a.packets, 0)::integer as actual, r.as_of, r.id as run_id, (f.forecast_date - r.as_of) as horizon_days
from forecast_items f
join forecast_runs r on r.id = f.run_id
join shops sh on sh.id = f.shop_id
left join product_daily_sales a on a.shop_id = f.shop_id and a.product_id = f.product_id and a.sale_date = f.forecast_date
where f.forecast_date < (now() at time zone sh.timezone)::date and r.as_of < f.forecast_date
order by f.shop_id, f.product_id, f.forecast_date, r.as_of desc, r.created_at desc;
grant select on forecast_vs_actual to authenticated;
revoke all on forecast_vs_actual from anon;
notify pgrst, 'reload schema';
