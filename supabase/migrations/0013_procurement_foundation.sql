-- 0013_procurement_foundation.sql   (LEVEL 3, phase 3)
-- Supplier schedule exceptions / temporary changes and pack sizes. Everything else the purchasing planner reads
-- already exists (schedules, order log, supplier_products, batches, forecasts).

create table supplier_schedule_exceptions (
  id             uuid primary key default gen_random_uuid(),
  shop_id        uuid not null,
  supplier_id    uuid not null,
  schedule_id    uuid references supplier_schedules(id) on delete cascade,   -- NULL = applies to every route that day
  exception_date date not null,                                              -- the ORDER date it applies to
  kind           text not null check (kind in ('unavailable', 'extra', 'cutoff_override', 'confirmed')),
  delivery_date  date,
  cutoff_time    time,
  note           text,
  created_by     uuid default auth.uid() references auth.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  foreign key (supplier_id, shop_id) references suppliers(id, shop_id) on delete cascade,
  check (kind <> 'extra' or (delivery_date is not null and delivery_date > exception_date)),
  check (kind <> 'cutoff_override' or cutoff_time is not null)
);
create unique index supplier_schedule_exceptions_unique
  on supplier_schedule_exceptions (supplier_id, coalesce(schedule_id, '00000000-0000-0000-0000-000000000000'::uuid), exception_date, kind);
create index supplier_schedule_exceptions_lookup on supplier_schedule_exceptions (shop_id, supplier_id, exception_date);

alter table supplier_schedule_exceptions enable row level security;
create policy supplier_schedule_exceptions_select on supplier_schedule_exceptions for select to authenticated using (is_shop_member(shop_id));
create policy supplier_schedule_exceptions_insert on supplier_schedule_exceptions for insert to authenticated
  with check (has_shop_role(shop_id, array['owner', 'admin']::member_role[]));
create policy supplier_schedule_exceptions_update on supplier_schedule_exceptions for update to authenticated
  using (has_shop_role(shop_id, array['owner', 'admin']::member_role[])) with check (has_shop_role(shop_id, array['owner', 'admin']::member_role[]));
create policy supplier_schedule_exceptions_delete on supplier_schedule_exceptions for delete to authenticated
  using (has_shop_role(shop_id, array['owner', 'admin']::member_role[]));
revoke all on supplier_schedule_exceptions from anon;
revoke truncate, references, trigger on supplier_schedule_exceptions from authenticated;

-- Packs: orders are rounded up to a multiple of this many packets (NULL = any quantity).
alter table supplier_products add column pack_multiple integer check (pack_multiple is null or pack_multiple > 0);
notify pgrst, 'reload schema';
