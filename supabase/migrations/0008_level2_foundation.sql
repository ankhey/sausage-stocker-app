-- 0008_level2_foundation.sql   (LEVEL 2)
-- Storage locations, location-aware movements, batch handling fields, storage history, permissions,
-- role management, tightened write paths, and the stock_positions / batch_ledger views.
-- Level 1 data is preserved. The only touch to existing movement rows is a ONE-TIME backfill of the
-- new location_id column (no quantity, type, time or user is changed).

-- ===== A. Shop settings: editable expiry thresholds (days) ====================================
alter table shops
  add column expiry_critical_days integer not null default 2 check (expiry_critical_days >= 0),
  add column expiry_high_days     integer not null default 5 check (expiry_high_days >= 0);
-- expiry_warning_days (Level 1) is the "moderate" threshold. Keep the three ordered.
update shops set expiry_critical_days = least(expiry_critical_days, expiry_warning_days),
                 expiry_high_days     = least(expiry_high_days,     expiry_warning_days);
alter table shops add constraint shops_expiry_thresholds_ordered
  check (expiry_critical_days <= expiry_high_days and expiry_high_days <= expiry_warning_days);

alter table shop_members add column display_name text;

-- ===== B. Storage locations ===================================================================
create type location_kind as enum ('chilled', 'frozen', 'return_processing');

create table storage_locations (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references shops(id) on delete restrict,
  name       text not null check (length(btrim(name)) > 0),
  kind       location_kind not null,
  saleable   boolean not null,                -- may stock here be sold? (return-processing never)
  is_default boolean not null default false,
  active     boolean not null default true,
  notes      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, shop_id),
  unique (shop_id, name),
  check (kind <> 'return_processing' or saleable = false)
);
create unique index storage_locations_one_default_per_kind on storage_locations (shop_id, kind) where is_default;
create trigger storage_locations_updated_at before update on storage_locations
  for each row execute function set_updated_at();

create function create_default_locations() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into storage_locations (shop_id, name, kind, saleable, is_default) values
    (new.id, 'Chiller',                   'chilled',           true,  true),
    (new.id, 'Freezer',                   'frozen',            true,  true),
    (new.id, 'Return-processing freezer', 'return_processing', false, true);
  return new;
end $$;
create trigger shops_default_locations after insert on shops
  for each row execute function create_default_locations();

insert into storage_locations (shop_id, name, kind, saleable, is_default)
select s.id, v.name, v.kind::location_kind, v.saleable, true
from shops s
cross join (values ('Chiller', 'chilled', true), ('Freezer', 'frozen', true),
                   ('Return-processing freezer', 'return_processing', false)) as v(name, kind, saleable)
on conflict do nothing;

create function default_location(p_shop_id uuid, p_kind location_kind) returns uuid
language sql stable security definer set search_path = public as $$
  select id from storage_locations
  where shop_id = p_shop_id and kind = p_kind and is_default and active limit 1;
$$;

-- ===== C. Batch handling fields (printed expiry is NEVER modified) ============================
alter table inventory_batches
  add column handling_deadline date,          -- approved use-by after e.g. thawing; the printed date stays untouched
  add column handling_source   text,          -- where that approved rule came from
  add column needs_verification boolean not null default false,
  add column verification_note text,
  add constraint inventory_batches_handling_source_required
    check (handling_deadline is null or length(btrim(coalesce(handling_source, ''))) > 0);

create function batch_effective_expiry(p_printed date, p_handling date) returns date
language sql immutable as $$
  select case when p_handling is null then p_printed else least(p_printed, p_handling) end;
$$;

-- ===== D. Location-aware, ordered movement ledger =============================================
alter table inventory_movements
  add column location_id uuid,
  add column source_type text,
  add column source_id   uuid,
  add column seq bigint generated always as identity;     -- deterministic ordering for history

alter table inventory_movements disable trigger movements_no_update;
update inventory_movements m
   set location_id = default_location(b.shop_id,
         case when b.storage_condition = 'frozen' then 'frozen'::location_kind else 'chilled'::location_kind end)
  from inventory_batches b
 where b.id = m.batch_id and m.location_id is null;
alter table inventory_movements enable trigger movements_no_update;

alter table inventory_movements alter column location_id set not null;
alter table inventory_movements add constraint inventory_movements_location_fk
  foreign key (location_id, shop_id) references storage_locations(id, shop_id);
create index movements_batch_location_idx on inventory_movements (batch_id, location_id);

do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'inventory_movements'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%movement_type%'
  loop
    execute format('alter table inventory_movements drop constraint %I', c.conname);
  end loop;
end $$;
alter table inventory_movements add constraint inventory_movements_sign_check check (
  (movement_type in ('receipt', 'return')                                  and quantity_change > 0) or
  (movement_type in ('sale', 'wastage', 'supplier_return', 'expiry_disposal') and quantity_change < 0) or
  (movement_type in ('adjustment', 'transfer', 'quarantine', 'release')    and quantity_change <> 0)
);

-- The balance guard now works per (batch, location): a transfer's "out" row cannot overdraw its source.
create or replace function guard_batch_balance() returns trigger
language plpgsql as $$
declare v_current integer;
begin
  perform 1 from inventory_batches where id = new.batch_id for update;
  select coalesce(sum(quantity_change), 0) into v_current
  from inventory_movements where batch_id = new.batch_id and location_id = new.location_id;
  if v_current + new.quantity_change < 0 then
    raise exception 'movement would make this location''s balance negative (current %, change %)',
      v_current, new.quantity_change using errcode = '23514';
  end if;
  return new;
end $$;

-- Sales only from saleable locations; customer returns only into non-saleable (return-processing) locations.
create function guard_movement_location() returns trigger
language plpgsql as $$
declare v_saleable boolean;
begin
  select saleable into v_saleable from storage_locations where id = new.location_id and shop_id = new.shop_id;
  if v_saleable is null then
    raise exception 'unknown storage location' using errcode = '23503';
  end if;
  if new.movement_type = 'sale' and not v_saleable then
    raise exception 'stock in a non-saleable location cannot be sold' using errcode = '23514';
  end if;
  if new.movement_type = 'return' and v_saleable then
    raise exception 'customer returns must go to a non-saleable (return-processing) location' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger movements_location_guard before insert on inventory_movements
  for each row execute function guard_movement_location();

create or replace function guard_batch_update() returns trigger
language plpgsql as $$
begin
  if new.quantity_received <> old.quantity_received
     or new.product_id  <> old.product_id
     or new.supplier_id <> old.supplier_id
     or new.shop_id     <> old.shop_id
     or new.delivery_id <> old.delivery_id
     or new.storage_condition <> old.storage_condition then
    raise exception 'batch quantity, identity and received storage condition are immutable; use a movement'
      using errcode = '23514';
  end if;
  return new;
end $$;

-- ===== E. Storage history (append-only) =======================================================
create function forbid_append_only_change() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '23514';
end $$;

create table batch_storage_history (
  id                      uuid primary key default gen_random_uuid(),
  shop_id                 uuid not null,
  batch_id                uuid not null,
  event                   text not null check (event in
    ('received', 'customer_return', 'chilled_to_frozen', 'frozen_to_chilled', 'quarantine', 'release', 'relocation')),
  from_location_id        uuid,
  to_location_id          uuid not null,
  from_kind               location_kind,
  to_kind                 location_kind not null,
  quantity                integer not null check (quantity > 0),
  thawed                  boolean not null default false,
  requires_verification   boolean not null default false,
  approved_use_by         date,
  approved_source         text,
  original_printed_expiry date not null,          -- snapshot of the label date; never changes
  transfer_id             uuid,                    -- FK added in 0010
  note                    text,
  occurred_at             timestamptz not null default now(),
  created_by              uuid default auth.uid() references auth.users(id) on delete set null,
  foreign key (batch_id, shop_id)           references inventory_batches(id, shop_id),
  foreign key (to_location_id, shop_id)     references storage_locations(id, shop_id),
  foreign key (from_location_id, shop_id)   references storage_locations(id, shop_id),
  check ((approved_use_by is null) = (approved_source is null))
);
create index batch_storage_history_batch_idx on batch_storage_history (batch_id, occurred_at);
create trigger batch_storage_history_append_only before update or delete on batch_storage_history
  for each row execute function forbid_append_only_change();

insert into batch_storage_history
  (shop_id, batch_id, event, from_location_id, to_location_id, from_kind, to_kind, quantity,
   original_printed_expiry, occurred_at, created_by)
select b.shop_id, b.id, 'received', null,
       default_location(b.shop_id, (case when b.storage_condition = 'frozen' then 'frozen' else 'chilled' end)::location_kind),
       null, (case when b.storage_condition = 'frozen' then 'frozen' else 'chilled' end)::location_kind,
       b.quantity_received, b.printed_expiry_date, b.created_at, b.created_by
from inventory_batches b;

-- ===== F. Permissions =========================================================================
-- owner/admin: everything.  inventory_operator: receive, transfer (no status change), wastage, returns.
-- sales_operator: sell and record customer returns (which only ever land in quarantine).
create function has_permission(p_shop_id uuid, p_action text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from shop_members m
    where m.shop_id = p_shop_id and m.user_id = auth.uid() and (
      m.role in ('owner', 'admin')
      or (m.role = 'inventory_operator' and p_action in ('sell', 'receive', 'transfer', 'customer_return', 'supplier_return', 'wastage'))
      or (m.role = 'sales_operator'      and p_action in ('sell', 'customer_return'))
    )
  );
$$;
revoke execute on function has_permission(uuid, text) from public, anon;
grant  execute on function has_permission(uuid, text) to authenticated;

-- ===== G. Level 1 write functions, upgraded (now SECURITY DEFINER with explicit permission checks) ==
create or replace function receive_delivery(
  p_shop_id uuid, p_idempotency_key uuid, p_supplier_id uuid, p_delivery_date date,
  p_delivery_note_ref text, p_notes text, p_rows jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_delivery_id uuid; v_batch_id uuid; v_ids uuid[] := '{}';
  v_row jsonb; v_idx integer; v_product_id uuid; v_expiry date; v_prod date; v_qty integer;
  v_cost numeric(12,2); v_storage storage_condition; v_loc uuid; v_loc_kind location_kind;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_permission(p_shop_id, 'receive') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null or p_delivery_date is null then
    raise exception 'idempotency key and delivery date are required' using errcode = '22023';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 200 then
    raise exception 'p_rows must be an array of 1 to 200 batch rows' using errcode = '22023';
  end if;
  perform 1 from suppliers where id = p_supplier_id and shop_id = p_shop_id and active;
  if not found then raise exception 'supplier not found or inactive' using errcode = '22023'; end if;

  insert into deliveries (shop_id, supplier_id, delivery_date, delivery_note_ref, notes, idempotency_key)
  values (p_shop_id, p_supplier_id, p_delivery_date, nullif(btrim(p_delivery_note_ref), ''),
          nullif(btrim(p_notes), ''), p_idempotency_key)
  on conflict (shop_id, idempotency_key) do nothing
  returning id into v_delivery_id;

  if v_delivery_id is null then
    select id into v_delivery_id from deliveries where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
    return jsonb_build_object('duplicate', true, 'delivery_id', v_delivery_id,
      'batch_ids', (select coalesce(jsonb_agg(id order by created_at, id), '[]'::jsonb)
                    from inventory_batches where delivery_id = v_delivery_id));
  end if;

  for v_row, v_idx in
    select e.value, e.ordinality::integer from jsonb_array_elements(p_rows) with ordinality as e
  loop
    begin
      v_product_id := (v_row ->> 'product_id')::uuid;
      v_expiry     := (v_row ->> 'printed_expiry_date')::date;
      v_prod       := nullif(v_row ->> 'production_date', '')::date;
      v_qty        := (v_row ->> 'quantity_received')::integer;
      v_cost       := nullif(v_row ->> 'purchase_cost_per_packet', '')::numeric(12,2);
      v_storage    := (v_row ->> 'storage_condition')::storage_condition;
      v_loc        := nullif(v_row ->> 'location_id', '')::uuid;
    exception when others then
      raise exception 'row %: malformed value (%)', v_idx, sqlerrm using errcode = '22023';
    end;

    if v_product_id is null then raise exception 'row %: product is required', v_idx using errcode = '22023'; end if;
    perform 1 from products where id = v_product_id and shop_id = p_shop_id and active;
    if not found then raise exception 'row %: product not found or inactive', v_idx using errcode = '22023'; end if;
    if v_expiry is null then raise exception 'row %: printed expiry date is required', v_idx using errcode = '22023'; end if;
    if v_storage is null then raise exception 'row %: storage condition is required', v_idx using errcode = '22023'; end if;
    if v_qty is null or v_qty <= 0 or v_qty > 1000000 then
      raise exception 'row %: quantity must be a whole number from 1 to 1,000,000', v_idx using errcode = '22023';
    end if;
    if v_expiry < p_delivery_date then
      raise exception 'row %: printed expiry date is before the delivery date', v_idx using errcode = '22023';
    end if;
    if v_prod is not null and (v_prod > v_expiry or v_prod > p_delivery_date) then
      raise exception 'row %: production date is after expiry or delivery date', v_idx using errcode = '22023';
    end if;

    if v_loc is null then
      v_loc := default_location(p_shop_id, (case when v_storage = 'frozen' then 'frozen' else 'chilled' end)::location_kind);
    end if;
    select kind into v_loc_kind from storage_locations where id = v_loc and shop_id = p_shop_id and active;
    if not found then raise exception 'row %: unknown or inactive storage location', v_idx using errcode = '22023'; end if;

    insert into inventory_batches (
      shop_id, delivery_id, product_id, supplier_id, supplier_batch_number, delivery_date,
      production_date, printed_expiry_date, storage_condition, quantity_received,
      purchase_cost_per_packet, notes
    ) values (
      p_shop_id, v_delivery_id, v_product_id, p_supplier_id,
      nullif(btrim(v_row ->> 'supplier_batch_number'), ''), p_delivery_date,
      v_prod, v_expiry, v_storage, v_qty, v_cost, nullif(btrim(v_row ->> 'notes'), '')
    ) returning id into v_batch_id;

    insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                     reference, source_type, source_id)
    values (p_shop_id, v_product_id, v_batch_id, v_loc, 'receipt', v_qty,
            coalesce(nullif(btrim(p_delivery_note_ref), ''), v_delivery_id::text), 'receipt', v_delivery_id);

    insert into batch_storage_history (shop_id, batch_id, event, to_location_id, to_kind, quantity, original_printed_expiry)
    values (p_shop_id, v_batch_id, 'received', v_loc, v_loc_kind, v_qty, v_expiry);

    v_ids := v_ids || v_batch_id;
  end loop;

  return jsonb_build_object('duplicate', false, 'delivery_id', v_delivery_id, 'batch_ids', to_jsonb(v_ids));
end $$;

create or replace function set_batch_safety(p_batch_id uuid, p_status batch_safety_status, p_note text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_batch inventory_batches%rowtype; v_pos record; v_wasted integer := 0;
  v_note text := nullif(btrim(p_note), '');
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  select * into v_batch from inventory_batches where id = p_batch_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;
  if not has_shop_role(v_batch.shop_id, array['owner', 'admin']::member_role[]) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v_batch.safety_status = 'discarded' then
    raise exception 'a discarded batch cannot be changed' using errcode = '22023';
  end if;
  if p_status = v_batch.safety_status then
    raise exception 'batch is already %', p_status using errcode = '22023';
  end if;
  if p_status in ('on_hold', 'discarded', 'recalled') and v_note is null then
    raise exception 'a reason is required to hold, recall or discard a batch' using errcode = '22023';
  end if;

  if p_status = 'discarded' then
    for v_pos in
      select location_id, sum(quantity_change)::integer as q
      from inventory_movements where batch_id = p_batch_id
      group by location_id having sum(quantity_change) > 0
    loop
      insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                       reference, reason, source_type, source_id)
      values (v_batch.shop_id, v_batch.product_id, p_batch_id, v_pos.location_id, 'wastage', -v_pos.q,
              'batch discarded', v_note, 'batch_safety', p_batch_id);
      v_wasted := v_wasted + v_pos.q;
    end loop;
  end if;

  update inventory_batches set safety_status = p_status, safety_note = v_note where id = p_batch_id;
  insert into batch_safety_events (shop_id, batch_id, from_status, to_status, note)
  values (v_batch.shop_id, p_batch_id, v_batch.safety_status, p_status, v_note);

  return jsonb_build_object('batch_id', p_batch_id, 'status', p_status, 'wasted_packets', v_wasted);
end $$;

-- ===== H. Writes to stock tables now go ONLY through the functions above/below ================
drop policy if exists inventory_movements_insert on inventory_movements;
drop policy if exists deliveries_insert          on deliveries;
drop policy if exists inventory_batches_insert   on inventory_batches;
drop policy if exists inventory_batches_update   on inventory_batches;
drop policy if exists batch_safety_events_insert on batch_safety_events;
revoke insert, update on inventory_movements, deliveries, inventory_batches, batch_safety_events from authenticated;

alter table storage_locations enable row level security;
alter table batch_storage_history enable row level security;
create policy storage_locations_select on storage_locations for select to authenticated using (is_shop_member(shop_id));
create policy storage_locations_insert on storage_locations for insert to authenticated
  with check (has_shop_role(shop_id, array['owner', 'admin']::member_role[]));
create policy storage_locations_update on storage_locations for update to authenticated
  using (has_shop_role(shop_id, array['owner', 'admin']::member_role[]))
  with check (has_shop_role(shop_id, array['owner', 'admin']::member_role[]));
create policy batch_storage_history_select on batch_storage_history for select to authenticated using (is_shop_member(shop_id));
revoke all on storage_locations, batch_storage_history from anon;
revoke delete, truncate, references, trigger on storage_locations from authenticated;
revoke insert, update, delete, truncate, references, trigger on batch_storage_history from authenticated;

-- ===== I. Staff management (owner only) =======================================================
create function list_shop_members(p_shop_id uuid)
returns table (user_id uuid, email text, display_name text, role member_role, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not is_shop_member(p_shop_id) then raise exception 'forbidden' using errcode = '42501'; end if;
  return query
    select m.user_id, u.email::text, m.display_name, m.role, m.created_at
    from shop_members m join auth.users u on u.id = m.user_id
    where m.shop_id = p_shop_id order by m.created_at;
end $$;

create function add_shop_member(p_shop_id uuid, p_email text, p_role member_role, p_display_name text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_user uuid;
begin
  if not has_shop_role(p_shop_id, array['owner']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role = 'owner' then raise exception 'there can only be one owner' using errcode = '22023'; end if;
  select id into v_user from auth.users where lower(email) = lower(btrim(p_email));
  if v_user is null then
    raise exception 'No account with that email. Create the user in Supabase Authentication first.' using errcode = '22023';
  end if;
  insert into shop_members (shop_id, user_id, role, display_name)
  values (p_shop_id, v_user, p_role, nullif(btrim(p_display_name), ''))
  on conflict (shop_id, user_id) do update
    set role = excluded.role, display_name = coalesce(excluded.display_name, shop_members.display_name)
    where shop_members.role <> 'owner';
  return v_user;
end $$;

create function remove_shop_member(p_shop_id uuid, p_user_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not has_shop_role(p_shop_id, array['owner']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  delete from shop_members where shop_id = p_shop_id and user_id = p_user_id and role <> 'owner';
end $$;

create function set_my_display_name(p_shop_id uuid, p_name text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update shop_members set display_name = nullif(btrim(p_name), '')
  where shop_id = p_shop_id and user_id = auth.uid();
end $$;

revoke execute on function list_shop_members(uuid), add_shop_member(uuid, text, member_role, text),
  remove_shop_member(uuid, uuid), set_my_display_name(uuid, text) from public, anon;
grant execute on function list_shop_members(uuid), add_shop_member(uuid, text, member_role, text),
  remove_shop_member(uuid, uuid), set_my_display_name(uuid, text) to authenticated;

-- ===== J. Views ===============================================================================
-- One row per (batch, storage location) that holds stock, with a precise sale-eligibility verdict.
create view stock_positions with (security_invoker = true) as
select
  p.shop_id, p.batch_id, b.product_id, pr.internal_code as product_code, pr.product_name, pr.category,
  b.supplier_id, s.supplier_name, b.supplier_batch_number, b.delivery_date, b.created_at as received_at,
  b.printed_expiry_date,
  batch_effective_expiry(b.printed_expiry_date, b.handling_deadline) as effective_expiry,
  b.safety_status, b.needs_verification,
  p.location_id, l.name as location_name, l.kind as location_kind, l.saleable as location_saleable,
  p.quantity,
  (now() at time zone sh.timezone)::date as today,
  (l.saleable and b.safety_status = 'ok' and not b.needs_verification
     and batch_effective_expiry(b.printed_expiry_date, b.handling_deadline) >= (now() at time zone sh.timezone)::date
     and p.quantity > 0) as sale_eligible,
  case
    when b.safety_status = 'discarded' then 'discarded'
    when batch_effective_expiry(b.printed_expiry_date, b.handling_deadline) < (now() at time zone sh.timezone)::date then 'expired'
    when b.safety_status = 'recalled' then 'recalled'
    when b.safety_status = 'on_hold' then 'on_hold'
    when b.needs_verification then 'needs_verification'
    when not l.saleable then 'quarantined'
    else null
  end as ineligible_reason
from (
  select shop_id, batch_id, location_id, sum(quantity_change)::integer as quantity
  from inventory_movements group by shop_id, batch_id, location_id having sum(quantity_change) > 0
) p
join inventory_batches b on b.id = p.batch_id
join products pr         on pr.id = b.product_id
join suppliers s         on s.id = b.supplier_id
join storage_locations l on l.id = p.location_id
join shops sh            on sh.id = p.shop_id;

drop view if exists batch_ledger;
create view batch_ledger with (security_invoker = true) as
select
  x.*,
  case
    when x.safety_status = 'discarded'                       then 'discarded'
    when x.quantity_remaining <= 0                           then 'depleted'
    when x.effective_expiry < x.today                        then 'expired'
    when x.safety_status = 'recalled'                        then 'recalled'
    when x.safety_status = 'on_hold'                         then 'on_hold'
    when x.needs_verification                                then 'needs_verification'
    when x.sellable_quantity = 0                             then 'quarantined'
    when x.effective_expiry <= x.today + x.expiry_warning_days then 'expiring_soon'
    else 'in_date'
  end as batch_status,
  (x.sellable_quantity > 0 and x.safety_status = 'ok' and not x.needs_verification
     and x.effective_expiry >= x.today) as eligible_for_sale,
  (x.effective_expiry - x.today) as days_to_expiry
from (
  select
    b.id as batch_id, b.shop_id, b.delivery_id,
    p.id as product_id, p.internal_code as product_code, p.barcode, p.product_name, p.category,
    b.supplier_id, s.supplier_name, b.storage_condition, b.supplier_batch_number,
    b.delivery_date, b.production_date, b.printed_expiry_date,
    b.quantity_received,
    coalesce(m.qty, 0)::integer as quantity_remaining,
    b.purchase_cost_per_packet, b.safety_status, b.safety_note, b.notes, b.created_at,
    (now() at time zone sh.timezone)::date as today,
    sh.expiry_warning_days, sh.expiry_critical_days, sh.expiry_high_days,
    batch_effective_expiry(b.printed_expiry_date, b.handling_deadline) as effective_expiry,
    b.handling_deadline, b.handling_source, b.needs_verification, b.verification_note,
    coalesce(m.sellable, 0)::integer    as sellable_quantity,
    coalesce(m.quarantined, 0)::integer as quarantined_quantity
  from inventory_batches b
  join products  p  on p.id  = b.product_id
  join suppliers s  on s.id  = b.supplier_id
  join shops     sh on sh.id = b.shop_id
  left join lateral (
    select sum(mv.quantity_change)                              as qty,
           sum(mv.quantity_change) filter (where l.saleable)     as sellable,
           sum(mv.quantity_change) filter (where not l.saleable) as quarantined
    from inventory_movements mv join storage_locations l on l.id = mv.location_id
    where mv.batch_id = b.id
  ) m on true
) x;
