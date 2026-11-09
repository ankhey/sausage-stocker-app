-- 0010_transfers_returns_adjustments.sql   (LEVEL 2)
-- Storage transfers (with storage history), customer/supplier returns, expiry processing,
-- inventory adjustments / wastage, and the stock movement history view.
-- Every function is one transaction, idempotent on its key, permission-checked, and posts movements.

-- ===== Tables =================================================================================
create table stock_transfers (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references shops(id) on delete restrict,
  idempotency_key uuid not null,
  transferred_at  timestamptz not null default now(),
  reason          text not null check (length(btrim(reason)) > 0),
  notes           text,
  created_by      uuid default auth.uid() references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (id, shop_id),
  unique (shop_id, idempotency_key)
);

create table stock_transfer_items (
  id                    uuid primary key default gen_random_uuid(),
  shop_id               uuid not null,
  transfer_id           uuid not null,
  batch_id              uuid not null,
  from_location_id      uuid not null,
  to_location_id        uuid not null,
  quantity              integer not null check (quantity > 0),
  movement_type         movement_type not null,
  event                 text not null,
  requires_verification boolean not null default false,
  approved_use_by       date,
  approved_source       text,
  out_movement_id       uuid not null references inventory_movements(id),
  in_movement_id        uuid not null references inventory_movements(id),
  foreign key (transfer_id, shop_id)      references stock_transfers(id, shop_id),
  foreign key (batch_id, shop_id)         references inventory_batches(id, shop_id),
  foreign key (from_location_id, shop_id) references storage_locations(id, shop_id),
  foreign key (to_location_id, shop_id)   references storage_locations(id, shop_id)
);
create index stock_transfer_items_transfer_idx on stock_transfer_items (transfer_id);

alter table batch_storage_history
  add constraint batch_storage_history_transfer_fk foreign key (transfer_id) references stock_transfers(id);

create table stock_returns (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null,
  idempotency_key uuid not null,
  kind            text not null check (kind in ('customer', 'supplier')),
  product_id      uuid not null,
  batch_id        uuid not null,
  supplier_id     uuid,
  location_id     uuid not null,                   -- where the stock sits (customer) / was taken from (supplier)
  quantity        integer not null check (quantity > 0),
  return_date     date not null default current_date,
  reason          text not null check (length(btrim(reason)) > 0),
  condition       text,                             -- customer: condition on return
  action_taken    text,
  reference       text,                             -- supplier reference
  status          text not null check (status in ('quarantined', 'released', 'disposed', 'processing', 'completed')),
  movement_id     uuid not null references inventory_movements(id),
  resolved_at     timestamptz,
  resolved_by     uuid references auth.users(id) on delete set null,
  resolution_note text,
  created_by      uuid default auth.uid() references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  foreign key (product_id, shop_id)  references products(id, shop_id),
  foreign key (batch_id, shop_id)    references inventory_batches(id, shop_id),
  foreign key (location_id, shop_id) references storage_locations(id, shop_id),
  foreign key (supplier_id, shop_id) references suppliers(id, shop_id),
  unique (shop_id, idempotency_key),
  check ((kind = 'customer' and status in ('quarantined', 'released', 'disposed'))
      or (kind = 'supplier' and status in ('processing', 'completed') and supplier_id is not null))
);
create index stock_returns_batch_idx on stock_returns (batch_id);

create table expiry_processing (
  id                  uuid primary key default gen_random_uuid(),
  shop_id             uuid not null,
  idempotency_key     uuid not null,
  batch_id            uuid not null,
  location_id         uuid not null,
  quantity            integer not null check (quantity > 0),
  printed_expiry_date date not null,
  reason              text not null check (length(btrim(reason)) > 0),
  decision            text not null check (decision in ('dispose', 'return_to_supplier')),
  notes               text,
  movement_id         uuid not null references inventory_movements(id),
  processed_at        timestamptz not null default now(),
  created_by          uuid default auth.uid() references auth.users(id) on delete set null,
  foreign key (batch_id, shop_id)    references inventory_batches(id, shop_id),
  foreign key (location_id, shop_id) references storage_locations(id, shop_id),
  unique (shop_id, idempotency_key)
);

create table inventory_adjustments (
  id                  uuid primary key default gen_random_uuid(),
  shop_id             uuid not null,
  idempotency_key     uuid not null,
  batch_id            uuid not null,
  location_id         uuid not null,
  reason_code         text not null check (reason_code in
    ('physical_count', 'damaged', 'missing', 'wastage', 'data_entry_correction', 'supplier_short_delivery')),
  previous_quantity   integer not null check (previous_quantity >= 0),
  adjustment_quantity integer not null check (adjustment_quantity <> 0),
  new_quantity        integer not null check (new_quantity >= 0),
  note                text,
  movement_id         uuid not null references inventory_movements(id),
  created_by          uuid default auth.uid() references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  foreign key (batch_id, shop_id)    references inventory_batches(id, shop_id),
  foreign key (location_id, shop_id) references storage_locations(id, shop_id),
  unique (shop_id, idempotency_key),
  check (new_quantity = previous_quantity + adjustment_quantity)
);

create trigger stock_transfers_append_only      before update or delete on stock_transfers      for each row execute function forbid_append_only_change();
create trigger stock_transfer_items_append_only before update or delete on stock_transfer_items for each row execute function forbid_append_only_change();
create trigger expiry_processing_append_only    before update or delete on expiry_processing    for each row execute function forbid_append_only_change();
create trigger inventory_adjustments_append_only before update or delete on inventory_adjustments for each row execute function forbid_append_only_change();

-- RLS: members read; all writes go through the functions below.
do $$
declare t text;
begin
  foreach t in array array['stock_transfers', 'stock_transfer_items', 'stock_returns', 'expiry_processing', 'inventory_adjustments'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (is_shop_member(shop_id))', t || '_select', t);
    execute format('revoke all on %I from anon', t);
    execute format('revoke insert, update, delete, truncate, references, trigger on %I from authenticated', t);
  end loop;
end $$;

-- ===== Internal: one audited move between two locations ========================================
-- Posts the out/in movement pair, records storage history, and applies thaw rules.
-- Callers check permissions and take idempotency; this is not exposed to clients.
create function apply_stock_move(
  p_shop_id uuid, p_batch_id uuid, p_from uuid, p_to uuid, p_qty integer, p_reason text,
  p_source_type text, p_source_id uuid, p_reference text,
  p_approved_use_by date, p_approved_source text, p_transfer_id uuid
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_batch inventory_batches%rowtype; v_from storage_locations%rowtype; v_to storage_locations%rowtype;
  v_pos integer; v_type movement_type; v_event text; v_out uuid; v_in uuid;
  v_thaw boolean; v_freeze boolean; v_verify boolean := false; v_src text;
begin
  select * into v_batch from inventory_batches where id = p_batch_id and shop_id = p_shop_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;
  select * into v_from from storage_locations where id = p_from and shop_id = p_shop_id and active;
  if not found then raise exception 'source location not found or inactive' using errcode = '22023'; end if;
  select * into v_to from storage_locations where id = p_to and shop_id = p_shop_id and active;
  if not found then raise exception 'destination location not found or inactive' using errcode = '22023'; end if;
  if p_from = p_to then raise exception 'source and destination must be different' using errcode = '22023'; end if;
  if p_qty is null or p_qty < 1 then raise exception 'quantity must be 1 or more' using errcode = '22023'; end if;
  v_src := nullif(btrim(p_approved_source), '');
  if (p_approved_use_by is null) <> (v_src is null) then
    raise exception 'an approved use-by date and its source must be given together' using errcode = '22023';
  end if;

  select coalesce(sum(quantity_change), 0) into v_pos
  from inventory_movements where batch_id = p_batch_id and location_id = p_from;
  if v_pos < p_qty then
    raise exception 'only % packets are held in "%"', v_pos, v_from.name using errcode = '22023', hint = 'insufficient_stock';
  end if;

  v_type := (case when v_from.saleable and not v_to.saleable then 'quarantine'
                  when not v_from.saleable and v_to.saleable then 'release'
                  else 'transfer' end)::movement_type;
  v_thaw   := v_from.kind <> 'chilled' and v_to.kind = 'chilled';
  v_freeze := v_from.kind =  'chilled' and v_to.kind <> 'chilled';
  v_event  := case when v_type = 'quarantine' then 'quarantine'
                   when v_type = 'release'    then 'release'
                   when v_thaw   then 'frozen_to_chilled'
                   when v_freeze then 'chilled_to_frozen'
                   else 'relocation' end;

  if v_thaw then
    if p_approved_use_by is null then
      -- No approved handling rule on record: flag the batch and keep it out of sales until verified.
      v_verify := true;
      update inventory_batches
         set needs_verification = true,
             verification_note = trim(coalesce(verification_note || ' ', '') ||
               'Thawed/moved to chilled on ' || to_char(now(), 'YYYY-MM-DD') || ' with no approved handling rule recorded.')
       where id = p_batch_id;
    else
      -- Never touches printed_expiry_date. Keeps the EARLIER of any existing and the new approved deadline.
      update inventory_batches
         set handling_source = case when handling_deadline is null or p_approved_use_by < handling_deadline
                                    then v_src else handling_source end,
             handling_deadline = case when handling_deadline is null then p_approved_use_by
                                      else least(handling_deadline, p_approved_use_by) end
       where id = p_batch_id;
    end if;
  end if;

  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type, source_id)
  values (p_shop_id, v_batch.product_id, p_batch_id, p_from, v_type, -p_qty, p_reference, p_reason, p_source_type, p_source_id)
  returning id into v_out;
  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type, source_id)
  values (p_shop_id, v_batch.product_id, p_batch_id, p_to, v_type, p_qty, p_reference, p_reason, p_source_type, p_source_id)
  returning id into v_in;

  insert into batch_storage_history (shop_id, batch_id, event, from_location_id, to_location_id, from_kind, to_kind,
                                     quantity, thawed, requires_verification, approved_use_by, approved_source,
                                     original_printed_expiry, transfer_id, note)
  values (p_shop_id, p_batch_id, v_event, p_from, p_to, v_from.kind, v_to.kind, p_qty, v_thaw, v_verify,
          p_approved_use_by, v_src, v_batch.printed_expiry_date, p_transfer_id, p_reason);

  return jsonb_build_object('movement_type', v_type, 'event', v_event, 'requires_verification', v_verify,
                            'status_change', v_from.saleable <> v_to.saleable,
                            'out_movement_id', v_out, 'in_movement_id', v_in);
end $$;
revoke execute on function apply_stock_move(uuid, uuid, uuid, uuid, integer, text, text, uuid, text, date, text, uuid)
  from public, anon, authenticated;

-- ===== Storage transfer / quarantine / release =================================================
-- p_items: [{batch_id, from_location_id, to_location_id, quantity, approved_use_by?, approved_source?}]
-- Moves that change saleable status (quarantine / release) need an owner or admin.
create function transfer_stock(
  p_shop_id uuid, p_idempotency_key uuid, p_transferred_at timestamptz,
  p_reason text, p_notes text, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_tf uuid; v_row record; v_res jsonb; v_when timestamptz;
  v_batch uuid; v_from uuid; v_to uuid; v_qty integer; v_ub date; v_src text;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_permission(p_shop_id, 'transfer') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'a reason is required for a transfer' using errcode = '22023'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 100 then
    raise exception 'a transfer needs 1 to 100 lines' using errcode = '22023';
  end if;
  v_when := coalesce(p_transferred_at, now());
  if v_when > now() + interval '5 minutes' or v_when < now() - interval '60 days' then
    raise exception 'transfer time must be within the last 60 days and not in the future' using errcode = '22023';
  end if;

  begin   -- lock every batch involved, in id order, before touching anything (prevents deadlocks)
    perform 1 from inventory_batches
      where shop_id = p_shop_id and id in (select (e.value ->> 'batch_id')::uuid from jsonb_array_elements(p_items) as e)
      order by id for update;
  exception when others then
    raise exception 'malformed transfer lines (%)', sqlerrm using errcode = '22023';
  end;

  insert into stock_transfers (shop_id, idempotency_key, transferred_at, reason, notes)
  values (p_shop_id, p_idempotency_key, v_when, btrim(p_reason), nullif(btrim(p_notes), ''))
  on conflict (shop_id, idempotency_key) do nothing returning id into v_tf;
  if v_tf is null then
    select id into v_tf from stock_transfers where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
    return jsonb_build_object('duplicate', true, 'transfer_id', v_tf);
  end if;

  for v_row in select e.value as item, e.ordinality::integer as line_no from jsonb_array_elements(p_items) with ordinality as e loop
    begin
      v_batch := (v_row.item ->> 'batch_id')::uuid;
      v_from  := (v_row.item ->> 'from_location_id')::uuid;
      v_to    := (v_row.item ->> 'to_location_id')::uuid;
      v_qty   := (v_row.item ->> 'quantity')::integer;
      v_ub    := nullif(v_row.item ->> 'approved_use_by', '')::date;
      v_src   := nullif(btrim(v_row.item ->> 'approved_source'), '');
    exception when others then
      raise exception 'line %: malformed value', v_row.line_no using errcode = '22023';
    end;
    begin
      v_res := apply_stock_move(p_shop_id, v_batch, v_from, v_to, v_qty, btrim(p_reason), 'transfer', v_tf,
                                'TRANSFER ' || left(v_tf::text, 8), v_ub, v_src, v_tf);
    exception when others then
      raise exception 'line %: %', v_row.line_no, sqlerrm using errcode = '22023';
    end;
    if (v_res ->> 'status_change')::boolean and not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then
      raise exception 'line %: moving stock into or out of quarantine needs an owner or admin', v_row.line_no using errcode = '42501';
    end if;
    insert into stock_transfer_items (shop_id, transfer_id, batch_id, from_location_id, to_location_id, quantity,
                                      movement_type, event, requires_verification, approved_use_by, approved_source,
                                      out_movement_id, in_movement_id)
    values (p_shop_id, v_tf, v_batch, v_from, v_to, v_qty, (v_res ->> 'movement_type')::movement_type, v_res ->> 'event',
            (v_res ->> 'requires_verification')::boolean, v_ub, v_src,
            (v_res ->> 'out_movement_id')::uuid, (v_res ->> 'in_movement_id')::uuid);
  end loop;

  return jsonb_build_object('duplicate', false, 'transfer_id', v_tf);
end $$;
revoke execute on function transfer_stock(uuid, uuid, timestamptz, text, text, jsonb) from public, anon;
grant  execute on function transfer_stock(uuid, uuid, timestamptz, text, text, jsonb) to authenticated;

-- Owner/admin confirms an approved handling rule for a batch that was flagged after thawing.
create function verify_batch_handling(p_batch_id uuid, p_approved_use_by date, p_source text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_batch inventory_batches%rowtype; v_src text := nullif(btrim(p_source), '');
begin
  select * into v_batch from inventory_batches where id = p_batch_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;
  if not has_shop_role(v_batch.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_src is null then raise exception 'the source of the approved handling rule is required' using errcode = '22023'; end if;
  update inventory_batches
     set needs_verification = false,
         handling_deadline = case when p_approved_use_by is null then handling_deadline
                                  when handling_deadline is null then p_approved_use_by
                                  else least(handling_deadline, p_approved_use_by) end,
         handling_source = case when p_approved_use_by is null then handling_source else v_src end,
         verification_note = trim(coalesce(verification_note || ' ', '') || 'Verified ' || to_char(now(), 'YYYY-MM-DD') ||
                                  ': ' || v_src || coalesce(' - ' || nullif(btrim(p_note), ''), ''))
   where id = p_batch_id;
end $$;
revoke execute on function verify_batch_handling(uuid, date, text, text) from public, anon;
grant  execute on function verify_batch_handling(uuid, date, text, text) to authenticated;

-- ===== Customer returns: always quarantined first ==============================================
create function record_customer_return(
  p_shop_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_quantity integer, p_return_date date,
  p_reason text, p_condition text, p_action_taken text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid; v_batch inventory_batches%rowtype; v_loc uuid; v_kind location_kind; v_move uuid;
  v_sold integer; v_returned integer;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_permission(p_shop_id, 'customer_return') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if p_quantity is null or p_quantity < 1 then raise exception 'quantity must be 1 or more' using errcode = '22023'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'a reason is required' using errcode = '22023'; end if;

  select * into v_batch from inventory_batches where id = p_batch_id and shop_id = p_shop_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;

  select id into v_id from stock_returns where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
  if v_id is not null then return jsonb_build_object('duplicate', true, 'return_id', v_id); end if;

  select coalesce(sum(a.quantity), 0) into v_sold
  from sales_batch_allocations a where a.batch_id = p_batch_id and a.shop_id = p_shop_id;
  select coalesce(sum(quantity), 0) into v_returned
  from stock_returns where batch_id = p_batch_id and kind = 'customer';
  if p_quantity > v_sold - v_returned then
    raise exception 'only % packets from this batch can still be returned (sold %, already returned %)',
      greatest(v_sold - v_returned, 0), v_sold, v_returned using errcode = '22023';
  end if;

  v_loc := default_location(p_shop_id, 'return_processing');
  if v_loc is null then raise exception 'no return-processing location is configured' using errcode = '22023'; end if;

  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type)
  values (p_shop_id, v_batch.product_id, p_batch_id, v_loc, 'return', p_quantity, 'CUSTOMER RETURN', btrim(p_reason), 'return')
  returning id into v_move;

  insert into stock_returns (shop_id, idempotency_key, kind, product_id, batch_id, location_id, quantity, return_date,
                             reason, condition, action_taken, status, movement_id)
  values (p_shop_id, p_idempotency_key, 'customer', v_batch.product_id, p_batch_id, v_loc, p_quantity,
          coalesce(p_return_date, current_date), btrim(p_reason), nullif(btrim(p_condition), ''),
          nullif(btrim(p_action_taken), ''), 'quarantined', v_move)
  returning id into v_id;

  select kind into v_kind from storage_locations where id = v_loc;
  insert into batch_storage_history (shop_id, batch_id, event, to_location_id, to_kind, quantity, original_printed_expiry, note)
  values (p_shop_id, p_batch_id, 'customer_return', v_loc, v_kind, p_quantity, v_batch.printed_expiry_date, btrim(p_reason));

  return jsonb_build_object('duplicate', false, 'return_id', v_id, 'status', 'quarantined');
end $$;
revoke execute on function record_customer_return(uuid, uuid, uuid, integer, date, text, text, text) from public, anon;
grant  execute on function record_customer_return(uuid, uuid, uuid, integer, date, text, text, text) to authenticated;

-- Owner/admin decides a quarantined customer return: release to a saleable location, or dispose.
create function resolve_customer_return(
  p_return_id uuid, p_outcome text, p_to_location_id uuid, p_note text,
  p_approved_use_by date default null, p_approved_source text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_ret stock_returns%rowtype; v_sale boolean; v_move uuid; v_note text := nullif(btrim(p_note), '');
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  select * into v_ret from stock_returns where id = p_return_id and kind = 'customer' for update;
  if not found then raise exception 'return not found' using errcode = '22023'; end if;
  if not has_shop_role(v_ret.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_ret.status <> 'quarantined' then raise exception 'this return has already been resolved' using errcode = '22023'; end if;
  if v_note is null then raise exception 'a note recording the decision is required' using errcode = '22023'; end if;
  perform 1 from inventory_batches where id = v_ret.batch_id for update;

  if p_outcome = 'release' then
    select saleable into v_sale from storage_locations where id = p_to_location_id and shop_id = v_ret.shop_id and active;
    if v_sale is null or not v_sale then raise exception 'choose an active, saleable destination location' using errcode = '22023'; end if;
    perform apply_stock_move(v_ret.shop_id, v_ret.batch_id, v_ret.location_id, p_to_location_id, v_ret.quantity, v_note,
                             'return', v_ret.id, 'RETURN RELEASED', p_approved_use_by, p_approved_source, null);
    update stock_returns set status = 'released', resolved_at = now(), resolved_by = auth.uid(), resolution_note = v_note
     where id = p_return_id;
  elsif p_outcome = 'dispose' then
    insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                     reference, reason, source_type, source_id)
    values (v_ret.shop_id, v_ret.product_id, v_ret.batch_id, v_ret.location_id, 'wastage', -v_ret.quantity,
            'RETURN DISPOSED', v_note, 'return', v_ret.id) returning id into v_move;
    update stock_returns set status = 'disposed', resolved_at = now(), resolved_by = auth.uid(), resolution_note = v_note
     where id = p_return_id;
  else
    raise exception 'outcome must be release or dispose' using errcode = '22023';
  end if;
  return jsonb_build_object('return_id', p_return_id, 'outcome', p_outcome);
end $$;
revoke execute on function resolve_customer_return(uuid, text, uuid, text, date, text) from public, anon;
grant  execute on function resolve_customer_return(uuid, text, uuid, text, date, text) to authenticated;

-- ===== Supplier returns ========================================================================
create function record_supplier_return(
  p_shop_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_location_id uuid, p_quantity integer,
  p_return_date date, p_reason text, p_reference text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_batch inventory_batches%rowtype; v_pos integer; v_move uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_permission(p_shop_id, 'supplier_return') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if p_quantity is null or p_quantity < 1 then raise exception 'quantity must be 1 or more' using errcode = '22023'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'a reason is required' using errcode = '22023'; end if;
  select * into v_batch from inventory_batches where id = p_batch_id and shop_id = p_shop_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;

  select id into v_id from stock_returns where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
  if v_id is not null then return jsonb_build_object('duplicate', true, 'return_id', v_id); end if;

  select coalesce(sum(quantity_change), 0) into v_pos from inventory_movements
   where batch_id = p_batch_id and location_id = p_location_id;
  if v_pos < p_quantity then
    raise exception 'only % packets of this batch are held in that location', v_pos using errcode = '22023', hint = 'insufficient_stock';
  end if;

  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type)
  values (p_shop_id, v_batch.product_id, p_batch_id, p_location_id, 'supplier_return', -p_quantity,
          coalesce(nullif(btrim(p_reference), ''), 'SUPPLIER RETURN'), btrim(p_reason), 'return')
  returning id into v_move;
  insert into stock_returns (shop_id, idempotency_key, kind, product_id, batch_id, supplier_id, location_id, quantity,
                             return_date, reason, reference, status, movement_id)
  values (p_shop_id, p_idempotency_key, 'supplier', v_batch.product_id, p_batch_id, v_batch.supplier_id, p_location_id,
          p_quantity, coalesce(p_return_date, current_date), btrim(p_reason), nullif(btrim(p_reference), ''), 'processing', v_move)
  returning id into v_id;
  return jsonb_build_object('duplicate', false, 'return_id', v_id, 'status', 'processing');
end $$;
revoke execute on function record_supplier_return(uuid, uuid, uuid, uuid, integer, date, text, text) from public, anon;
grant  execute on function record_supplier_return(uuid, uuid, uuid, uuid, integer, date, text, text) to authenticated;

-- Status bookkeeping only (the stock already left via the movement above).
create function complete_supplier_return(p_return_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare v_ret stock_returns%rowtype;
begin
  select * into v_ret from stock_returns where id = p_return_id and kind = 'supplier' for update;
  if not found then raise exception 'return not found' using errcode = '22023'; end if;
  if not has_permission(v_ret.shop_id, 'supplier_return') then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_ret.status = 'completed' then return; end if;
  update stock_returns set status = 'completed', resolved_at = now(), resolved_by = auth.uid(),
         resolution_note = nullif(btrim(p_note), '') where id = p_return_id;
end $$;
revoke execute on function complete_supplier_return(uuid, text) from public, anon;
grant  execute on function complete_supplier_return(uuid, text) to authenticated;

-- ===== Expiry processing (owner/admin) =========================================================
create function process_expiry(
  p_shop_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_location_id uuid, p_quantity integer,
  p_reason text, p_decision text, p_notes text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid; v_batch inventory_batches%rowtype; v_pos integer; v_move uuid; v_today date; v_saleable boolean;
  v_unsaleable boolean;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if p_quantity is null or p_quantity < 1 then raise exception 'quantity must be 1 or more' using errcode = '22023'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'a reason is required' using errcode = '22023'; end if;
  if p_decision not in ('dispose', 'return_to_supplier') then raise exception 'decision must be dispose or return_to_supplier' using errcode = '22023'; end if;

  select * into v_batch from inventory_batches where id = p_batch_id and shop_id = p_shop_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;
  select id into v_id from expiry_processing where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
  if v_id is not null then return jsonb_build_object('duplicate', true, 'processing_id', v_id); end if;

  select (now() at time zone timezone)::date into v_today from shops where id = p_shop_id;
  select saleable into v_saleable from storage_locations where id = p_location_id and shop_id = p_shop_id;
  if v_saleable is null then raise exception 'storage location not found' using errcode = '22023'; end if;
  v_unsaleable := batch_effective_expiry(v_batch.printed_expiry_date, v_batch.handling_deadline) < v_today
                  or v_batch.safety_status <> 'ok' or v_batch.needs_verification or not v_saleable;
  if not v_unsaleable then
    raise exception 'this stock is still in date and saleable; record it as wastage instead' using errcode = '22023';
  end if;

  select coalesce(sum(quantity_change), 0) into v_pos from inventory_movements
   where batch_id = p_batch_id and location_id = p_location_id;
  if v_pos < p_quantity then
    raise exception 'only % packets of this batch are held in that location', v_pos using errcode = '22023', hint = 'insufficient_stock';
  end if;

  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type)
  values (p_shop_id, v_batch.product_id, p_batch_id, p_location_id, 'expiry_disposal', -p_quantity,
          'EXPIRY ' || upper(replace(p_decision, '_', ' ')), btrim(p_reason), 'expiry_processing')
  returning id into v_move;
  insert into expiry_processing (shop_id, idempotency_key, batch_id, location_id, quantity, printed_expiry_date,
                                 reason, decision, notes, movement_id)
  values (p_shop_id, p_idempotency_key, p_batch_id, p_location_id, p_quantity, v_batch.printed_expiry_date,
          btrim(p_reason), p_decision, nullif(btrim(p_notes), ''), v_move)
  returning id into v_id;
  return jsonb_build_object('duplicate', false, 'processing_id', v_id);
end $$;
revoke execute on function process_expiry(uuid, uuid, uuid, uuid, integer, text, text, text) from public, anon;
grant  execute on function process_expiry(uuid, uuid, uuid, uuid, integer, text, text, text) to authenticated;

-- ===== Adjustments and wastage =================================================================
-- Give EITHER p_change (signed) OR p_new_quantity (a physical count). Damaged/wastage reduce stock and may be
-- recorded by an inventory operator; every other reason needs an owner/admin.
create function adjust_stock(
  p_shop_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_location_id uuid,
  p_reason_code text, p_change integer, p_new_quantity integer, p_note text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid; v_batch inventory_batches%rowtype; v_prev integer; v_delta integer; v_move uuid; v_type movement_type;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key required' using errcode = '22023'; end if;
  if p_reason_code not in ('physical_count', 'damaged', 'missing', 'wastage', 'data_entry_correction', 'supplier_short_delivery') then
    raise exception 'unknown adjustment reason' using errcode = '22023';
  end if;
  if p_reason_code in ('damaged', 'wastage') then
    if not has_permission(p_shop_id, 'wastage') then raise exception 'forbidden' using errcode = '42501'; end if;
  elsif not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then
    raise exception 'forbidden: adjustments need an owner or admin' using errcode = '42501';
  end if;
  if (p_change is null) = (p_new_quantity is null) then
    raise exception 'give either a quantity change or a counted quantity, not both' using errcode = '22023';
  end if;

  select * into v_batch from inventory_batches where id = p_batch_id and shop_id = p_shop_id for update;
  if not found then raise exception 'batch not found' using errcode = '22023'; end if;
  select id into v_id from inventory_adjustments where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
  if v_id is not null then return jsonb_build_object('duplicate', true, 'adjustment_id', v_id); end if;

  select coalesce(sum(quantity_change), 0) into v_prev from inventory_movements
   where batch_id = p_batch_id and location_id = p_location_id;
  v_delta := case when p_change is not null then p_change else p_new_quantity - v_prev end;
  if v_delta = 0 then raise exception 'no change: the quantity already matches' using errcode = '22023'; end if;
  if v_prev + v_delta < 0 then
    raise exception 'this would make the location balance negative (current %)', v_prev using errcode = '22023';
  end if;
  if p_reason_code in ('damaged', 'wastage') and v_delta > 0 then
    raise exception 'damaged or wasted stock must reduce the quantity' using errcode = '22023';
  end if;

  v_type := (case when p_reason_code in ('damaged', 'wastage') then 'wastage' else 'adjustment' end)::movement_type;
  insert into inventory_movements (shop_id, product_id, batch_id, location_id, movement_type, quantity_change,
                                   reference, reason, source_type)
  values (p_shop_id, v_batch.product_id, p_batch_id, p_location_id, v_type, v_delta,
          'ADJUSTMENT ' || p_reason_code, nullif(btrim(p_note), ''), 'adjustment')
  returning id into v_move;
  insert into inventory_adjustments (shop_id, idempotency_key, batch_id, location_id, reason_code, previous_quantity,
                                     adjustment_quantity, new_quantity, note, movement_id)
  values (p_shop_id, p_idempotency_key, p_batch_id, p_location_id, p_reason_code, v_prev, v_delta, v_prev + v_delta,
          nullif(btrim(p_note), ''), v_move)
  returning id into v_id;
  return jsonb_build_object('duplicate', false, 'adjustment_id', v_id, 'previous_quantity', v_prev, 'new_quantity', v_prev + v_delta);
end $$;
revoke execute on function adjust_stock(uuid, uuid, uuid, uuid, text, integer, integer, text) from public, anon;
grant  execute on function adjust_stock(uuid, uuid, uuid, uuid, text, integer, integer, text) to authenticated;

-- ===== Movement history: running balances per batch + location ================================
create view stock_movement_history with (security_invoker = true) as
select
  m.seq, m.id as movement_id, m.created_at, m.shop_id,
  m.product_id, p.internal_code as product_code, p.product_name,
  m.batch_id, b.supplier_batch_number, b.supplier_id, s.supplier_name,
  m.location_id, l.name as location_name,
  m.movement_type, m.quantity_change,
  (sum(m.quantity_change) over (partition by m.batch_id, m.location_id order by m.seq) - m.quantity_change)::integer as previous_quantity,
  (sum(m.quantity_change) over (partition by m.batch_id, m.location_id order by m.seq))::integer as resulting_quantity,
  m.reference, m.reason, m.source_type, m.source_id, m.created_by,
  coalesce(sm.display_name, 'User ' || left(m.created_by::text, 6)) as created_by_name
from inventory_movements m
join products p          on p.id = m.product_id
join inventory_batches b on b.id = m.batch_id
join suppliers s         on s.id = b.supplier_id
join storage_locations l on l.id = m.location_id
left join shop_members sm on sm.shop_id = m.shop_id and sm.user_id = m.created_by;
