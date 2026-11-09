-- 0009_sales_fefo.sql   (LEVEL 2)
-- Sales transactions and the server-side FEFO allocation engine.
-- Allocation is decided INSIDE the database function, under row locks, never trusted from the browser.

create table sales_transactions (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references shops(id) on delete restrict,
  idempotency_key uuid not null,
  occurred_at     timestamptz not null default now(),   -- when the sale happened (device time if recorded offline, never in the future)
  created_at      timestamptz not null default now(),   -- when the server accepted it
  reference       text,
  notes           text,
  total_packets   integer not null check (total_packets > 0),
  line_count      integer not null check (line_count > 0),
  has_override    boolean not null default false,
  created_by      uuid default auth.uid() references auth.users(id) on delete set null,
  unique (id, shop_id),
  unique (shop_id, idempotency_key)
);
create index sales_transactions_recent_idx on sales_transactions (shop_id, occurred_at desc);

create table sales_transaction_items (
  id             uuid primary key default gen_random_uuid(),
  shop_id        uuid not null,
  transaction_id uuid not null,
  line_no        integer not null,
  product_id     uuid not null,
  quantity       integer not null check (quantity > 0),
  foreign key (transaction_id, shop_id) references sales_transactions(id, shop_id),
  foreign key (product_id, shop_id)     references products(id, shop_id),
  unique (transaction_id, line_no),
  unique (id, shop_id)
);
create index sales_items_product_idx on sales_transaction_items (shop_id, product_id);

-- Exactly which batch/location supplied each sale line (the audit trail of every allocation).
create table sales_batch_allocations (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null,
  item_id         uuid not null,
  batch_id        uuid not null,
  location_id     uuid not null,
  quantity        integer not null check (quantity > 0),
  movement_id     uuid not null references inventory_movements(id),
  allocation_mode text not null check (allocation_mode in ('fefo', 'manual')),
  override_reason text,
  expiry_at_sale  date not null,                 -- effective expiry of the batch at the moment of sale
  fefo_rank       integer,
  created_at      timestamptz not null default now(),
  foreign key (item_id, shop_id)    references sales_transaction_items(id, shop_id),
  foreign key (batch_id, shop_id)   references inventory_batches(id, shop_id),
  foreign key (location_id, shop_id) references storage_locations(id, shop_id),
  check (allocation_mode = 'fefo' or length(btrim(coalesce(override_reason, ''))) > 0)
);
create index sales_alloc_batch_idx on sales_batch_allocations (batch_id);
create index sales_alloc_item_idx  on sales_batch_allocations (item_id);

create trigger sales_transactions_append_only before update or delete on sales_transactions
  for each row execute function forbid_append_only_change();
create trigger sales_items_append_only before update or delete on sales_transaction_items
  for each row execute function forbid_append_only_change();
create trigger sales_alloc_append_only before update or delete on sales_batch_allocations
  for each row execute function forbid_append_only_change();

alter table sales_transactions      enable row level security;
alter table sales_transaction_items enable row level security;
alter table sales_batch_allocations enable row level security;
create policy sales_transactions_select on sales_transactions      for select to authenticated using (is_shop_member(shop_id));
create policy sales_items_select        on sales_transaction_items for select to authenticated using (is_shop_member(shop_id));
create policy sales_alloc_select        on sales_batch_allocations for select to authenticated using (is_shop_member(shop_id));
revoke all on sales_transactions, sales_transaction_items, sales_batch_allocations from anon;
revoke insert, update, delete, truncate, references, trigger
  on sales_transactions, sales_transaction_items, sales_batch_allocations from authenticated;

-- Daily packets sold per product (the demand history used for expiry-risk estimates).
create view product_daily_sales with (security_invoker = true) as
select t.shop_id, i.product_id, (t.occurred_at at time zone sh.timezone)::date as sale_date,
       sum(i.quantity)::integer as packets
from sales_transaction_items i
join sales_transactions t on t.id = i.transaction_id
join shops sh on sh.id = t.shop_id
group by t.shop_id, i.product_id, (t.occurred_at at time zone sh.timezone)::date;

-- Read-only FEFO preview for the sales screen. The final allocation is recomputed by record_sale().
create function preview_fefo(p_shop_id uuid, p_product_id uuid, p_quantity integer)
returns table (batch_id uuid, location_id uuid, location_name text, supplier_batch_number text,
               effective_expiry date, available integer, take integer)
language sql stable set search_path = public as $$
  with ranked as (
    select sp.*,
           coalesce(sum(sp.quantity) over (
             order by sp.effective_expiry, sp.delivery_date, sp.received_at, sp.batch_id, sp.location_id
             rows between unbounded preceding and 1 preceding), 0) as before_qty
    from stock_positions sp
    where sp.shop_id = p_shop_id and sp.product_id = p_product_id and sp.sale_eligible
  )
  select r.batch_id, r.location_id, r.location_name, r.supplier_batch_number, r.effective_expiry,
         r.quantity, least(r.quantity, p_quantity - r.before_qty)::integer
  from ranked r
  where r.before_qty < p_quantity
  order by r.effective_expiry, r.delivery_date, r.received_at, r.batch_id, r.location_id;
$$;
grant execute on function preview_fefo(uuid, uuid, integer) to authenticated;
revoke execute on function preview_fefo(uuid, uuid, integer) from public, anon;

create function sale_summary(p_tx uuid) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'transaction_id', t.id, 'total_packets', t.total_packets, 'occurred_at', t.occurred_at,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', i.product_id, 'quantity', i.quantity,
        'allocations', coalesce((
          select jsonb_agg(jsonb_build_object(
            'batch_id', a.batch_id, 'location_id', a.location_id, 'quantity', a.quantity,
            'expiry', a.expiry_at_sale, 'mode', a.allocation_mode)
            order by a.fefo_rank nulls last, a.created_at, a.id)
          from sales_batch_allocations a where a.item_id = i.id), '[]'::jsonb))
        order by i.line_no)
      from sales_transaction_items i where i.transaction_id = t.id), '[]'::jsonb))
  from sales_transactions t where t.id = p_tx;
$$;
revoke execute on function sale_summary(uuid) from public, anon, authenticated;

-- Atomic, idempotent sale. One call = one transaction: every line is allocated or none are.
-- p_items: [{product_id, quantity, overrides?: [{batch_id, location_id, quantity}], override_reason?}]
-- Without "overrides" the engine allocates FEFO: earliest effective expiry first, then earliest received.
-- Deadlock note: batches are locked per product in product-id order; if Postgres still reports a deadlock
-- (40P01) the client may safely retry with the same idempotency key.
create function record_sale(
  p_shop_id uuid, p_idempotency_key uuid, p_occurred_at timestamptz,
  p_reference text, p_notes text, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_tx uuid; v_occurred timestamptz; v_total integer; v_lines integer; v_distinct integer; v_has_override boolean;
  v_row record; v_pid uuid; v_qty integer; v_ovs jsonb; v_reason text; v_line integer;
  v_item_id uuid; v_remaining integer; v_take integer; v_rank integer;
  v_cand record; v_pos record; v_ov jsonb; v_ov_batch uuid; v_ov_loc uuid; v_ov_qty integer; v_move uuid;
  v_ref text;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_permission(p_shop_id, 'sell') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 100 then
    raise exception 'a sale needs 1 to 100 lines' using errcode = '22023';
  end if;

  v_occurred := least(coalesce(p_occurred_at, now()), now());
  if v_occurred < now() - interval '60 days' then
    raise exception 'sale time is more than 60 days in the past' using errcode = '22023';
  end if;

  begin
    select sum((e.value ->> 'quantity')::integer), count(*), count(distinct (e.value ->> 'product_id')::uuid),
           coalesce(bool_or(jsonb_typeof(e.value -> 'overrides') = 'array' and jsonb_array_length(e.value -> 'overrides') > 0), false)
      into v_total, v_lines, v_distinct, v_has_override
    from jsonb_array_elements(p_items) as e;
  exception when others then
    raise exception 'malformed sale lines (%)', sqlerrm using errcode = '22023';
  end;
  if v_distinct <> v_lines then
    raise exception 'each product may appear once per sale; combine the quantities' using errcode = '22023';
  end if;
  if v_total is null or v_total <= 0 then
    raise exception 'a sale must contain at least one packet' using errcode = '22023';
  end if;

  insert into sales_transactions (shop_id, idempotency_key, occurred_at, reference, notes, total_packets, line_count, has_override)
  values (p_shop_id, p_idempotency_key, v_occurred, nullif(btrim(p_reference), ''), nullif(btrim(p_notes), ''),
          v_total, v_lines, v_has_override)
  on conflict (shop_id, idempotency_key) do nothing
  returning id into v_tx;

  if v_tx is null then      -- same key already accepted: report it, change nothing
    select id into v_tx from sales_transactions where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
    return sale_summary(v_tx) || jsonb_build_object('duplicate', true);
  end if;
  v_ref := coalesce(nullif(btrim(p_reference), ''), 'SALE ' || left(v_tx::text, 8));

  for v_row in
    select e.value as item, e.ordinality::integer as line_no
    from jsonb_array_elements(p_items) with ordinality as e
    order by (e.value ->> 'product_id')::uuid
  loop
    v_pid    := (v_row.item ->> 'product_id')::uuid;
    v_qty    := (v_row.item ->> 'quantity')::integer;
    v_line   := v_row.line_no;
    v_ovs    := v_row.item -> 'overrides';
    v_reason := nullif(btrim(v_row.item ->> 'override_reason'), '');

    if v_qty is null or v_qty < 1 or v_qty > 1000000 then
      raise exception 'line %: quantity must be a whole number of packets, 1 or more', v_line using errcode = '22023';
    end if;
    perform 1 from products where id = v_pid and shop_id = p_shop_id and active;
    if not found then raise exception 'line %: unknown or inactive product', v_line using errcode = '22023'; end if;

    -- Serialise concurrent sales of this product. Taken before the stock query below, so that query
    -- (a new statement) sees every sale committed while we waited for the lock.
    perform 1 from inventory_batches where shop_id = p_shop_id and product_id = v_pid order by id for update;

    insert into sales_transaction_items (shop_id, transaction_id, line_no, product_id, quantity)
    values (p_shop_id, v_tx, v_line, v_pid, v_qty) returning id into v_item_id;

    v_remaining := v_qty;

    if v_ovs is null or jsonb_typeof(v_ovs) <> 'array' or jsonb_array_length(v_ovs) = 0 then
      -- ---------- FEFO ----------
      v_rank := 0;
      for v_cand in
        select sp.batch_id, sp.location_id, sp.quantity, sp.effective_expiry
        from stock_positions sp
        where sp.shop_id = p_shop_id and sp.product_id = v_pid and sp.sale_eligible
        order by sp.effective_expiry, sp.delivery_date, sp.received_at, sp.batch_id, sp.location_id
      loop
        exit when v_remaining = 0;
        v_take := least(v_remaining, v_cand.quantity);
        v_rank := v_rank + 1;
        insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                         reference, source_type, source_id)
        values (p_shop_id, v_pid, v_cand.batch_id, v_cand.location_id, 'sale', -v_take, v_ref, 'sale', v_tx)
        returning id into v_move;
        insert into sales_batch_allocations (shop_id, item_id, batch_id, location_id, quantity, movement_id,
                                             allocation_mode, expiry_at_sale, fefo_rank)
        values (p_shop_id, v_item_id, v_cand.batch_id, v_cand.location_id, v_take, v_move, 'fefo', v_cand.effective_expiry, v_rank);
        v_remaining := v_remaining - v_take;
      end loop;
      if v_remaining > 0 then
        raise exception 'line %: insufficient sellable stock. Requested %, available %',
          v_line, v_qty, v_qty - v_remaining using errcode = '22023', hint = 'insufficient_stock';
      end if;
    else
      -- ---------- Manual batch selection (owner/admin, reason required) ----------
      if not has_permission(p_shop_id, 'override_batch') or not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then
        raise exception 'forbidden: choosing a batch manually needs an owner or admin' using errcode = '42501';
      end if;
      if v_reason is null then
        raise exception 'line %: a reason is required when choosing the batch manually', v_line using errcode = '22023';
      end if;
      for v_ov in select e.value from jsonb_array_elements(v_ovs) as e loop
        begin
          v_ov_batch := (v_ov ->> 'batch_id')::uuid;
          v_ov_loc   := (v_ov ->> 'location_id')::uuid;
          v_ov_qty   := (v_ov ->> 'quantity')::integer;
        exception when others then
          raise exception 'line %: malformed batch selection', v_line using errcode = '22023';
        end;
        if v_ov_qty is null or v_ov_qty < 1 then
          raise exception 'line %: batch quantity must be 1 or more', v_line using errcode = '22023';
        end if;
        select sp.* into v_pos from stock_positions sp
          where sp.shop_id = p_shop_id and sp.product_id = v_pid and sp.batch_id = v_ov_batch and sp.location_id = v_ov_loc;
        if not found then
          raise exception 'line %: the chosen batch/location holds no stock', v_line using errcode = '22023';
        end if;
        if not v_pos.sale_eligible then
          raise exception 'line %: batch % cannot be sold (%)', v_line,
            coalesce(v_pos.supplier_batch_number, '(no batch no.)'), v_pos.ineligible_reason using errcode = '22023';
        end if;
        if v_ov_qty > v_pos.quantity then
          raise exception 'line %: only % packets are available in the chosen batch', v_line, v_pos.quantity using errcode = '22023';
        end if;
        if v_ov_qty > v_remaining then
          raise exception 'line %: chosen batch quantities exceed the quantity sold', v_line using errcode = '22023';
        end if;
        insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                         reference, reason, source_type, source_id)
        values (p_shop_id, v_pid, v_ov_batch, v_ov_loc, 'sale', -v_ov_qty, v_ref, 'manual batch: ' || v_reason, 'sale', v_tx)
        returning id into v_move;
        insert into sales_batch_allocations (shop_id, item_id, batch_id, location_id, quantity, movement_id,
                                             allocation_mode, override_reason, expiry_at_sale)
        values (p_shop_id, v_item_id, v_ov_batch, v_ov_loc, v_ov_qty, v_move, 'manual', v_reason, v_pos.effective_expiry);
        v_remaining := v_remaining - v_ov_qty;
      end loop;
      if v_remaining <> 0 then
        raise exception 'line %: chosen batch quantities do not add up to the quantity sold', v_line using errcode = '22023';
      end if;
    end if;
  end loop;

  return sale_summary(v_tx) || jsonb_build_object('duplicate', false);
end $$;
revoke execute on function record_sale(uuid, uuid, timestamptz, text, text, jsonb) from public, anon;
grant  execute on function record_sale(uuid, uuid, timestamptz, text, text, jsonb) to authenticated;
