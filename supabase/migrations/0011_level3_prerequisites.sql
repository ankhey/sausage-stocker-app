-- 0011_level3_prerequisites.sql   (LEVEL 3, phase 1)
-- Adds ONLY what sales analytics and the data-readiness gate need. No existing data is rewritten.
--  1. price/cost snapshots on new sales (so profit is never computed from today's prices)
--  2. sales_line_facts      : one row per batch allocation, with supplier, category and storage
--  3. product_daily_net_movement : per product per day, used to detect stock-out (possibly demand-censored) days

-- ===== 1. Snapshots (NULL for sales made before this migration: the true price at the time is unknown) ====
alter table sales_transaction_items
  add column unit_price numeric(12,2) check (unit_price is null or unit_price >= 0);
alter table sales_batch_allocations
  add column unit_cost numeric(12,2) check (unit_cost is null or unit_cost >= 0);

create function snapshot_sale_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.unit_price is null then
    select selling_price into new.unit_price from products where id = new.product_id and shop_id = new.shop_id;
  end if;
  return new;
end $$;
create trigger sales_items_price_snapshot before insert on sales_transaction_items
  for each row execute function snapshot_sale_item_price();

create function snapshot_sale_allocation_cost() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.unit_cost is null then
    select purchase_cost_per_packet into new.unit_cost from inventory_batches where id = new.batch_id and shop_id = new.shop_id;
  end if;
  return new;
end $$;
create trigger sales_alloc_cost_snapshot before insert on sales_batch_allocations
  for each row execute function snapshot_sale_allocation_cost();

-- ===== 2. Sales facts: the real source batch (and therefore supplier) of every packet sold =====
create view sales_line_facts with (security_invoker = true) as
select
  a.shop_id, t.id as transaction_id,
  (t.occurred_at at time zone sh.timezone)::date as sale_date, t.occurred_at,
  i.product_id, p.category, b.storage_condition, b.supplier_id, s.supplier_name, a.batch_id,
  a.quantity, i.unit_price, a.unit_cost, a.allocation_mode
from sales_batch_allocations a
join sales_transaction_items i on i.id = a.item_id
join sales_transactions t      on t.id = i.transaction_id
join products p                on p.id = i.product_id
join inventory_batches b       on b.id = a.batch_id
join suppliers s               on s.id = b.supplier_id
join shops sh                  on sh.id = t.shop_id;

-- ===== 3. Daily net movement in SALEABLE locations (cumulative sum = stock on hand at close of day) =====
-- Limits: expired / held stock still counts as on hand here, and an offline sale is dated by when it synchronised.
create view product_daily_net_movement with (security_invoker = true) as
select
  m.shop_id, m.product_id, (m.created_at at time zone sh.timezone)::date as day,
  sum(m.quantity_change) filter (where l.saleable)::integer as net_sellable,
  sum(-m.quantity_change) filter (where m.movement_type = 'sale')::integer as sold,
  sum(m.quantity_change) filter (where m.movement_type = 'receipt')::integer as received
from inventory_movements m
join storage_locations l on l.id = m.location_id
join shops sh on sh.id = m.shop_id
group by m.shop_id, m.product_id, (m.created_at at time zone sh.timezone)::date;

grant select on sales_line_facts, product_daily_net_movement to authenticated;
revoke all on sales_line_facts, product_daily_net_movement from anon;
notify pgrst, 'reload schema';
