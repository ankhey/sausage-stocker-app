-- 0014_proposed_lpos.sql   (LEVEL 3, phase 4)
-- Proposed LPOs (internal, never sent to a supplier), their approval workflow with a full audit trail, revisions for
-- amendments, and the OFFICIAL organisational LPO register (a separate record linked to the approved proposal).
-- Chain kept: Proposed LPO -> approved -> Official LPO -> (GRN -> actual batch receipts: next phase).
-- Writes go only through the functions below; clients can read what their shop owns.

alter table shops add column address text, add column phone text, add column email text;

-- ===== Tables ==================================================================================
create table proposed_lpos (
  id                   uuid primary key default gen_random_uuid(),
  shop_id              uuid not null references shops(id) on delete restrict,
  seq                  integer not null,
  lpo_number           text not null,
  idempotency_key      uuid not null,
  supplier_id          uuid not null,
  status               text not null default 'draft' check (status in
    ('draft', 'pending', 'verified', 'approved', 'official_recorded', 'partially_received', 'fully_received', 'cancelled')),
  current_revision     integer not null default 1 check (current_revision >= 1),
  proposed_order_date  date not null,
  expected_delivery_date date,
  justification        text,
  other_charges        numeric(12,2) not null default 0 check (other_charges >= 0),
  other_charges_note   text,
  notes                text,
  source               text not null default 'manual' check (source in ('manual', 'planner')),
  prepared_by          uuid default auth.uid() references auth.users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  foreign key (supplier_id, shop_id) references suppliers(id, shop_id),
  unique (id, shop_id), unique (shop_id, seq), unique (shop_id, lpo_number), unique (shop_id, idempotency_key),
  check (expected_delivery_date is null or expected_delivery_date >= proposed_order_date)
);
create trigger proposed_lpos_updated_at before update on proposed_lpos for each row execute function set_updated_at();
create index proposed_lpos_status_idx on proposed_lpos (shop_id, status, created_at desc);

create table proposed_lpo_items (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null,
  lpo_id        uuid not null,
  revision      integer not null check (revision >= 1),
  line_no       integer not null,
  product_id    uuid not null,
  quantity      integer not null check (quantity > 0 and quantity <= 1000000),
  unit_price    numeric(12,2) check (unit_price is null or unit_price >= 0),
  justification text,
  foreign key (lpo_id, shop_id)     references proposed_lpos(id, shop_id),
  foreign key (product_id, shop_id) references products(id, shop_id),
  unique (id, shop_id), unique (lpo_id, revision, line_no), unique (lpo_id, revision, product_id)
);

-- Superseded revisions and anything past draft can never be edited or deleted; only a draft's current revision can be replaced.
create function guard_lpo_items() returns trigger language plpgsql as $$
declare v_status text; v_rev integer;
begin
  select status, current_revision into v_status, v_rev from proposed_lpos where id = coalesce(old.lpo_id, new.lpo_id);
  if tg_op = 'INSERT' then
    if new.revision <> v_rev then raise exception 'items can only be added to the current revision' using errcode = '23514'; end if;
    return new;
  end if;
  if v_status <> 'draft' or old.revision <> v_rev then
    raise exception 'only the lines of a draft LPO can be changed; amend the LPO to create a new revision' using errcode = '23514';
  end if;
  return coalesce(new, old);
end $$;
create trigger proposed_lpo_items_guard before insert or update or delete on proposed_lpo_items for each row execute function guard_lpo_items();

create table lpo_status_history (
  id          uuid primary key default gen_random_uuid(),
  shop_id     uuid not null,
  lpo_id      uuid not null,
  revision    integer not null,
  from_status text,
  to_status   text not null,
  note        text,
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  foreign key (lpo_id, shop_id) references proposed_lpos(id, shop_id)
);
create index lpo_status_history_lpo_idx on lpo_status_history (lpo_id, created_at);
create trigger lpo_status_history_append_only before update or delete on lpo_status_history for each row execute function forbid_append_only_change();

create table official_lpos (
  id                  uuid primary key default gen_random_uuid(),
  shop_id             uuid not null,
  proposed_lpo_id     uuid not null,
  proposed_revision   integer not null,                  -- the approved revision this was based on
  supplier_id         uuid not null,
  official_lpo_number text not null check (length(btrim(official_lpo_number)) > 0),
  official_lpo_date   date not null,
  total_amount        numeric(14,2) not null check (total_amount >= 0),     -- as stated on the official document
  computed_total      numeric(14,2) not null,                                -- lines + other charges, for comparison
  document_reference  text,                                                   -- where the signed document is kept (no file upload yet)
  notes               text,
  status              text not null default 'registered' check (status in ('registered', 'cancelled')),
  recorded_by         uuid default auth.uid() references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  foreign key (proposed_lpo_id, shop_id) references proposed_lpos(id, shop_id),
  foreign key (supplier_id, shop_id)     references suppliers(id, shop_id),
  unique (id, shop_id), unique (shop_id, official_lpo_number), unique (proposed_lpo_id)
);
create table official_lpo_items (
  id               uuid primary key default gen_random_uuid(),
  shop_id          uuid not null,
  official_lpo_id  uuid not null,
  line_no          integer not null,
  product_id       uuid not null,
  quantity         integer not null check (quantity > 0),
  unit_price       numeric(12,2) not null check (unit_price >= 0),
  foreign key (official_lpo_id, shop_id) references official_lpos(id, shop_id),
  foreign key (product_id, shop_id)      references products(id, shop_id),
  unique (id, shop_id), unique (official_lpo_id, line_no), unique (official_lpo_id, product_id)
);
create trigger official_lpo_items_append_only before update or delete on official_lpo_items for each row execute function forbid_append_only_change();

do $$
declare t text;
begin
  foreach t in array array['proposed_lpos', 'proposed_lpo_items', 'lpo_status_history', 'official_lpos', 'official_lpo_items'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (is_shop_member(shop_id))', t || '_select', t);
    execute format('revoke all on %I from anon', t);
    execute format('revoke insert, update, delete, truncate, references, trigger on %I from authenticated', t);
  end loop;
end $$;

create view proposed_lpo_summary with (security_invoker = true) as
select l.id, l.shop_id, l.lpo_number, l.status, l.supplier_id, s.supplier_name, l.proposed_order_date, l.expected_delivery_date,
       l.current_revision, l.other_charges, l.source, l.created_at, l.updated_at,
       count(i.id)::integer as line_count, coalesce(sum(i.quantity), 0)::integer as packets,
       coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2) as subtotal,
       (coalesce(sum(i.quantity * i.unit_price), 0) + l.other_charges)::numeric(14,2) as grand_total,
       (count(i.id) filter (where i.unit_price is null))::integer as unpriced_lines
from proposed_lpos l
join suppliers s on s.id = l.supplier_id
left join proposed_lpo_items i on i.lpo_id = l.id and i.revision = l.current_revision
group by l.id, s.supplier_name;
grant select on proposed_lpo_summary to authenticated;
revoke all on proposed_lpo_summary from anon;

-- ===== Internal helper: validate and insert the lines of one revision ==========================
create function lpo_insert_items(p_shop_id uuid, p_lpo uuid, p_revision integer, p_supplier uuid, p_items jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare v_row record; v_pid uuid; v_qty integer; v_price numeric(12,2); v_n integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 200 then
    raise exception 'an LPO needs 1 to 200 lines' using errcode = '22023';
  end if;
  for v_row in select e.value as item, e.ordinality::integer as n from jsonb_array_elements(p_items) with ordinality as e loop
    begin
      v_pid := (v_row.item ->> 'product_id')::uuid;
      v_qty := (v_row.item ->> 'quantity')::integer;
      v_price := nullif(v_row.item ->> 'unit_price', '')::numeric(12,2);
    exception when others then
      raise exception 'line %: malformed value', v_row.n using errcode = '22023';
    end;
    perform 1 from products where id = v_pid and shop_id = p_shop_id and active;
    if not found then raise exception 'line %: product not found or inactive', v_row.n using errcode = '22023'; end if;
    perform 1 from supplier_products where product_id = v_pid and supplier_id = p_supplier and shop_id = p_shop_id and active;
    if not found then raise exception 'line %: this supplier is not linked to that product', v_row.n using errcode = '22023'; end if;
    insert into proposed_lpo_items (shop_id, lpo_id, revision, line_no, product_id, quantity, unit_price, justification)
    values (p_shop_id, p_lpo, p_revision, v_row.n, v_pid, v_qty, v_price, nullif(btrim(v_row.item ->> 'justification'), ''));
    v_n := v_n + 1;
  end loop;
  return v_n;
exception when unique_violation then
  raise exception 'a product appears twice on this LPO' using errcode = '22023';
end $$;
revoke execute on function lpo_insert_items(uuid, uuid, integer, uuid, jsonb) from public, anon, authenticated;

-- ===== Create ===================================================================================
create function create_proposed_lpo(
  p_shop_id uuid, p_idempotency_key uuid, p_supplier_id uuid, p_order_date date, p_expected_delivery date,
  p_justification text, p_notes text, p_other_charges numeric, p_source text, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_seq integer; v_num text;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not has_shop_role(p_shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_idempotency_key is null or p_order_date is null then raise exception 'idempotency key and order date are required' using errcode = '22023'; end if;
  perform 1 from suppliers where id = p_supplier_id and shop_id = p_shop_id and active;
  if not found then raise exception 'supplier not found or inactive' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtext('lpo:' || p_shop_id::text));
  select id, lpo_number into v_id, v_num from proposed_lpos where shop_id = p_shop_id and idempotency_key = p_idempotency_key;
  if v_id is not null then return jsonb_build_object('duplicate', true, 'id', v_id, 'lpo_number', v_num); end if;

  select coalesce(max(seq), 0) + 1 into v_seq from proposed_lpos where shop_id = p_shop_id;
  v_num := 'PLPO-' || lpad(v_seq::text, 4, '0');
  insert into proposed_lpos (shop_id, seq, lpo_number, idempotency_key, supplier_id, proposed_order_date, expected_delivery_date, justification, notes, other_charges, source)
  values (p_shop_id, v_seq, v_num, p_idempotency_key, p_supplier_id, p_order_date, p_expected_delivery, nullif(btrim(p_justification), ''),
          nullif(btrim(p_notes), ''), coalesce(p_other_charges, 0), case when p_source = 'planner' then 'planner' else 'manual' end)
  returning id into v_id;
  perform lpo_insert_items(p_shop_id, v_id, 1, p_supplier_id, p_items);
  insert into lpo_status_history (shop_id, lpo_id, revision, from_status, to_status, note) values (p_shop_id, v_id, 1, null, 'draft', 'Created');
  return jsonb_build_object('duplicate', false, 'id', v_id, 'lpo_number', v_num);
end $$;

-- ===== Edit a DRAFT in place (supplier may change while it is still a draft) ====================
create function save_proposed_lpo_draft(
  p_id uuid, p_supplier_id uuid, p_order_date date, p_expected_delivery date, p_justification text, p_notes text,
  p_other_charges numeric, p_other_charges_note text, p_items jsonb
) returns void
language plpgsql security definer set search_path = public as $$
declare v_l proposed_lpos%rowtype;
begin
  select * into v_l from proposed_lpos where id = p_id for update;
  if not found then raise exception 'LPO not found' using errcode = '22023'; end if;
  if not has_shop_role(v_l.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_l.status <> 'draft' then raise exception 'only a draft can be edited; use an amendment for a submitted LPO' using errcode = '22023'; end if;
  perform 1 from suppliers where id = p_supplier_id and shop_id = v_l.shop_id and active;
  if not found then raise exception 'supplier not found or inactive' using errcode = '22023'; end if;
  delete from proposed_lpo_items where lpo_id = p_id and revision = v_l.current_revision;
  update proposed_lpos set supplier_id = p_supplier_id, proposed_order_date = p_order_date, expected_delivery_date = p_expected_delivery,
    justification = nullif(btrim(p_justification), ''), notes = nullif(btrim(p_notes), ''), other_charges = coalesce(p_other_charges, 0),
    other_charges_note = nullif(btrim(p_other_charges_note), '') where id = p_id;
  perform lpo_insert_items(v_l.shop_id, p_id, v_l.current_revision, p_supplier_id, p_items);
end $$;

-- ===== Workflow transitions =====================================================================
-- draft -> pending (submit) | pending -> verified | pending -> draft (return) | verified -> approved (owner only) |
-- verified -> draft (return) | draft/pending/verified/approved -> cancelled | official_recorded -> cancelled (owner only)
create function transition_proposed_lpo(p_id uuid, p_to text, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare v_l proposed_lpos%rowtype; v_note text := nullif(btrim(p_note), ''); v_ok boolean; v_unpriced integer; v_lines integer; v_owner boolean;
begin
  if auth.uid() is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  select * into v_l from proposed_lpos where id = p_id for update;
  if not found then raise exception 'LPO not found' using errcode = '22023'; end if;
  if not has_shop_role(v_l.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  v_owner := has_shop_role(v_l.shop_id, array['owner']::member_role[]);

  v_ok := (v_l.status, p_to) in (('draft', 'pending'), ('pending', 'verified'), ('pending', 'draft'), ('verified', 'approved'), ('verified', 'draft'),
                                 ('draft', 'cancelled'), ('pending', 'cancelled'), ('verified', 'cancelled'), ('approved', 'cancelled'), ('official_recorded', 'cancelled'));
  if not v_ok then raise exception 'an LPO cannot move from % to %', v_l.status, p_to using errcode = '22023'; end if;
  if p_to = 'approved' and not v_owner then raise exception 'only the owner can approve an LPO' using errcode = '42501'; end if;
  if v_l.status = 'official_recorded' and not v_owner then raise exception 'only the owner can cancel an LPO with an official LPO recorded' using errcode = '42501'; end if;
  if p_to in ('draft', 'cancelled') and v_note is null then raise exception 'a note is required' using errcode = '22023'; end if;

  if p_to = 'pending' then
    select count(*), count(*) filter (where unit_price is null) into v_lines, v_unpriced
      from proposed_lpo_items where lpo_id = p_id and revision = v_l.current_revision;
    if v_lines = 0 then raise exception 'add at least one product before submitting' using errcode = '22023'; end if;
    if v_unpriced > 0 then raise exception '% line(s) have no unit price; enter every price before submitting', v_unpriced using errcode = '22023'; end if;
  end if;

  update proposed_lpos set status = p_to where id = p_id;
  if p_to = 'cancelled' then update official_lpos set status = 'cancelled' where proposed_lpo_id = p_id; end if;
  insert into lpo_status_history (shop_id, lpo_id, revision, from_status, to_status, note) values (v_l.shop_id, p_id, v_l.current_revision, v_l.status, p_to, v_note);
end $$;

-- ===== Amend a submitted LPO: a NEW revision; the old one stays on record; approval starts again ==
create function amend_proposed_lpo(
  p_id uuid, p_reason text, p_expected_delivery date, p_other_charges numeric, p_notes text, p_items jsonb
) returns integer
language plpgsql security definer set search_path = public as $$
declare v_l proposed_lpos%rowtype; v_rev integer;
begin
  select * into v_l from proposed_lpos where id = p_id for update;
  if not found then raise exception 'LPO not found' using errcode = '22023'; end if;
  if not has_shop_role(v_l.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_l.status not in ('pending', 'verified', 'approved') then
    raise exception 'only a pending, verified or approved LPO can be amended (drafts are edited directly; after an official LPO is recorded, cancel and prepare a new one)' using errcode = '22023';
  end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'a reason is required for an amendment' using errcode = '22023'; end if;
  v_rev := v_l.current_revision + 1;
  update proposed_lpos set current_revision = v_rev, status = 'pending', expected_delivery_date = p_expected_delivery,
    other_charges = coalesce(p_other_charges, 0), notes = nullif(btrim(p_notes), '') where id = p_id;
  perform lpo_insert_items(v_l.shop_id, p_id, v_rev, v_l.supplier_id, p_items);
  if exists (select 1 from proposed_lpo_items where lpo_id = p_id and revision = v_rev and unit_price is null) then
    raise exception 'every line needs a unit price in an amendment' using errcode = '22023';
  end if;
  insert into lpo_status_history (shop_id, lpo_id, revision, from_status, to_status, note)
  values (v_l.shop_id, p_id, v_rev, v_l.status, 'pending', 'Amendment: ' || btrim(p_reason));
  return v_rev;
end $$;

-- ===== Official LPO registration (separate record; the approved proposal is not itself an official LPO) ==
-- p_items: [{product_id, quantity, unit_price}]; products must be on the approved revision and quantities may not exceed it.
create function register_official_lpo(
  p_id uuid, p_number text, p_date date, p_total numeric, p_document_reference text, p_notes text, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_l proposed_lpos%rowtype; v_off uuid; v_row record; v_pid uuid; v_qty integer; v_price numeric(12,2); v_approved integer; v_computed numeric(14,2) := 0;
begin
  select * into v_l from proposed_lpos where id = p_id for update;
  if not found then raise exception 'LPO not found' using errcode = '22023'; end if;
  if not has_shop_role(v_l.shop_id, array['owner', 'admin']::member_role[]) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_l.status <> 'approved' then raise exception 'only an approved LPO can have an official LPO recorded' using errcode = '22023'; end if;
  if nullif(btrim(p_number), '') is null or p_date is null or p_total is null or p_total < 0 then
    raise exception 'the official LPO number, date and total amount are required' using errcode = '22023';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 then raise exception 'the official LPO needs at least one line' using errcode = '22023'; end if;

  insert into official_lpos (shop_id, proposed_lpo_id, proposed_revision, supplier_id, official_lpo_number, official_lpo_date, total_amount, computed_total, document_reference, notes)
  values (v_l.shop_id, p_id, v_l.current_revision, v_l.supplier_id, btrim(p_number), p_date, p_total, 0, nullif(btrim(p_document_reference), ''), nullif(btrim(p_notes), ''))
  returning id into v_off;

  for v_row in select e.value as item, e.ordinality::integer as n from jsonb_array_elements(p_items) with ordinality as e loop
    begin
      v_pid := (v_row.item ->> 'product_id')::uuid; v_qty := (v_row.item ->> 'quantity')::integer; v_price := (v_row.item ->> 'unit_price')::numeric(12,2);
    exception when others then raise exception 'line %: malformed value', v_row.n using errcode = '22023'; end;
    select quantity into v_approved from proposed_lpo_items where lpo_id = p_id and revision = v_l.current_revision and product_id = v_pid;
    if not found then raise exception 'line %: that product is not on the approved LPO', v_row.n using errcode = '22023'; end if;
    if v_qty is null or v_qty < 1 or v_qty > v_approved then
      raise exception 'line %: quantity must be between 1 and the approved %', v_row.n, v_approved using errcode = '22023';
    end if;
    if v_price is null or v_price < 0 then raise exception 'line %: unit price is required', v_row.n using errcode = '22023'; end if;
    insert into official_lpo_items (shop_id, official_lpo_id, line_no, product_id, quantity, unit_price) values (v_l.shop_id, v_off, v_row.n, v_pid, v_qty, v_price);
    v_computed := v_computed + v_qty * v_price;
  end loop;
  v_computed := v_computed + v_l.other_charges;
  update official_lpos set computed_total = v_computed where id = v_off;       -- computed_total is set once, inside this transaction
  update proposed_lpos set status = 'official_recorded' where id = p_id;
  insert into lpo_status_history (shop_id, lpo_id, revision, from_status, to_status, note)
  values (v_l.shop_id, p_id, v_l.current_revision, 'approved', 'official_recorded', 'Official LPO ' || btrim(p_number) || ' recorded');
  return jsonb_build_object('official_id', v_off, 'computed_total', v_computed, 'total_mismatch', abs(v_computed - p_total) > 0.01);
exception when unique_violation then
  raise exception 'that official LPO number is already registered' using errcode = '23505';
end $$;

revoke execute on function create_proposed_lpo(uuid, uuid, uuid, date, date, text, text, numeric, text, jsonb) from public, anon;
revoke execute on function save_proposed_lpo_draft(uuid, uuid, date, date, text, text, numeric, text, jsonb) from public, anon;
revoke execute on function transition_proposed_lpo(uuid, text, text) from public, anon;
revoke execute on function amend_proposed_lpo(uuid, text, date, numeric, text, jsonb) from public, anon;
revoke execute on function register_official_lpo(uuid, text, date, numeric, text, text, jsonb) from public, anon;
grant execute on function create_proposed_lpo(uuid, uuid, uuid, date, date, text, text, numeric, text, jsonb) to authenticated;
grant execute on function save_proposed_lpo_draft(uuid, uuid, date, date, text, text, numeric, text, jsonb) to authenticated;
grant execute on function transition_proposed_lpo(uuid, text, text) to authenticated;
grant execute on function amend_proposed_lpo(uuid, text, date, numeric, text, jsonb) to authenticated;
grant execute on function register_official_lpo(uuid, text, date, numeric, text, text, jsonb) to authenticated;
notify pgrst, 'reload schema';
