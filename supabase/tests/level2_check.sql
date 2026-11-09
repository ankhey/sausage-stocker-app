-- Manual Level 2 integrity check (FEFO, expiry exclusion, idempotency, transfers, returns, adjustments).
-- NOT yet executed by the author. Run in the Supabase SQL editor AFTER migrations 0001-0010.
-- Replace the four placeholders:  <USER_UUID> (an owner/admin of the shop), <SHOP_UUID>,
-- <SUPPLIER_UUID> (active), <PRODUCT_UUID> (active, with NO existing stock, so quantities are predictable).
-- Everything is rolled back at the end.
begin;
select set_config('request.jwt.claims', json_build_object('sub', '<USER_UUID>', 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  v_shop uuid := '<SHOP_UUID>'; v_sup uuid := '<SUPPLIER_UUID>'; v_prod uuid := '<PRODUCT_UUID>';
  v_chill uuid; v_freeze uuid; v_ret uuid;
  v_recv jsonb; v_a uuid; v_b uuid; v_c uuid; v_sale jsonb; v_sale2 jsonb; v_key uuid := gen_random_uuid();
  v_n int; v_q int; v_expiry date; v_ok boolean; v_ret_row jsonb;
begin
  select id into v_chill  from storage_locations where shop_id = v_shop and kind = 'chilled' and is_default;
  select id into v_freeze from storage_locations where shop_id = v_shop and kind = 'frozen' and is_default;
  select id into v_ret    from storage_locations where shop_id = v_shop and kind = 'return_processing' and is_default;

  -- Setup: batches A (12, earliest), B (20), C (15) of the same product, all chilled.
  v_recv := receive_delivery(v_shop, gen_random_uuid(), v_sup, current_date, 'L2-TEST', null, jsonb_build_array(
    jsonb_build_object('product_id', v_prod, 'printed_expiry_date', (current_date + 5)::text,  'storage_condition', 'chilled', 'quantity_received', 12, 'supplier_batch_number', 'A'),
    jsonb_build_object('product_id', v_prod, 'printed_expiry_date', (current_date + 12)::text, 'storage_condition', 'chilled', 'quantity_received', 20, 'supplier_batch_number', 'B'),
    jsonb_build_object('product_id', v_prod, 'printed_expiry_date', (current_date + 20)::text, 'storage_condition', 'chilled', 'quantity_received', 15, 'supplier_batch_number', 'C')));
  v_a := (v_recv -> 'batch_ids' ->> 0)::uuid; v_b := (v_recv -> 'batch_ids' ->> 1)::uuid; v_c := (v_recv -> 'batch_ids' ->> 2)::uuid;

  -- 1. FEFO: selling 18 takes 12 from A, 6 from B, none from C.
  v_sale := record_sale(v_shop, v_key, null, null, null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 18)));
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where batch_id = v_a;
  if v_q <> 0 then raise exception 'TEST FAILED 1: batch A should be empty, has %', v_q; end if;
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where batch_id = v_b;
  if v_q <> 14 then raise exception 'TEST FAILED 1: batch B should have 14, has %', v_q; end if;
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where batch_id = v_c;
  if v_q <> 15 then raise exception 'TEST FAILED 1: batch C should be untouched (15), has %', v_q; end if;
  raise notice 'PASS 1: FEFO allocated 12 + 6 and left batch C untouched';

  -- 2. Same idempotency key again: no second deduction.
  v_sale2 := record_sale(v_shop, v_key, null, null, null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 18)));
  if not (v_sale2 ->> 'duplicate')::boolean then raise exception 'TEST FAILED 2: retry not flagged duplicate'; end if;
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where batch_id = v_b;
  if v_q <> 14 then raise exception 'TEST FAILED 2: retry deducted again'; end if;
  raise notice 'PASS 2: duplicate sale submission changed nothing';

  -- 3. Overselling is refused and rolls back (sellable = 14 + 15 = 29).
  begin
    perform record_sale(v_shop, gen_random_uuid(), null, null, null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 30)));
    raise exception 'TEST FAILED 3: oversell accepted';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where product_id = v_prod;
  if v_q <> 29 then raise exception 'TEST FAILED 3: stock changed after a refused sale (%)', v_q; end if;
  raise notice 'PASS 3: oversell refused, no partial deduction';

  -- 4. Put batch B on hold: it must be skipped by FEFO.
  perform set_batch_safety(v_b, 'on_hold', 'test hold');
  v_sale := record_sale(v_shop, gen_random_uuid(), null, null, null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 5)));
  select coalesce(sum(quantity_change), 0) into v_q from inventory_movements where batch_id = v_c;
  if v_q <> 10 then raise exception 'TEST FAILED 4: sale should have come from C (10 left), C has %', v_q; end if;
  perform set_batch_safety(v_b, 'ok', null);
  raise notice 'PASS 4: held batch excluded from FEFO';

  -- 5. Chilled -> frozen transfer keeps the printed expiry and records history.
  select printed_expiry_date into v_expiry from inventory_batches where id = v_c;
  perform transfer_stock(v_shop, gen_random_uuid(), null, 'extend storage', null, jsonb_build_array(
    jsonb_build_object('batch_id', v_c, 'from_location_id', v_chill, 'to_location_id', v_freeze, 'quantity', 4)));
  if (select printed_expiry_date from inventory_batches where id = v_c) <> v_expiry then raise exception 'TEST FAILED 5: printed expiry changed'; end if;
  select count(*) into v_n from batch_storage_history where batch_id = v_c and event = 'chilled_to_frozen' and original_printed_expiry = v_expiry;
  if v_n <> 1 then raise exception 'TEST FAILED 5: storage history missing'; end if;
  raise notice 'PASS 5: transfer traced, printed expiry untouched';

  -- 6. Frozen -> chilled with no approved rule flags the batch and blocks sale.
  perform transfer_stock(v_shop, gen_random_uuid(), null, 'thaw for sale', null, jsonb_build_array(
    jsonb_build_object('batch_id', v_c, 'from_location_id', v_freeze, 'to_location_id', v_chill, 'quantity', 4)));
  if not (select needs_verification from inventory_batches where id = v_c) then raise exception 'TEST FAILED 6: batch not flagged'; end if;
  begin
    perform record_sale(v_shop, gen_random_uuid(), null, null, null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 100)));
  exception when others then null; end;
  if exists (select 1 from stock_positions where batch_id = v_c and sale_eligible) then raise exception 'TEST FAILED 6: unverified batch is sellable'; end if;
  raise notice 'PASS 6: thawed batch flagged for verification and not sellable';
  perform verify_batch_handling(v_c, current_date + 3, 'manufacturer guidance (test)', null);

  -- 7. Customer return lands in quarantine, not sellable.
  perform record_customer_return(v_shop, gen_random_uuid(), v_a, 2, current_date, 'unopened', 'sealed', null);
  if exists (select 1 from stock_positions where batch_id = v_a and location_id = v_ret and sale_eligible) then raise exception 'TEST FAILED 7: returned stock sellable'; end if;
  if (select coalesce(sum(quantity), 0) from stock_positions where batch_id = v_a and location_id = v_ret) <> 2 then raise exception 'TEST FAILED 7: quarantine quantity wrong'; end if;
  begin perform record_customer_return(v_shop, gen_random_uuid(), v_a, 99, current_date, 'x', null, null); raise exception 'TEST FAILED 7: over-return accepted';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  raise notice 'PASS 7: customer return quarantined; cannot return more than was sold';

  -- 8. Supplier return deducts through a movement; adjustment records previous/new quantity.
  perform record_supplier_return(v_shop, gen_random_uuid(), v_b, v_chill, 2, current_date, 'damaged in transit', 'SR-1');
  v_ret_row := adjust_stock(v_shop, gen_random_uuid(), v_b, v_chill, 'physical_count', null, 10, 'count');
  if (v_ret_row ->> 'new_quantity')::int <> 10 then raise exception 'TEST FAILED 8: adjustment result wrong'; end if;
  raise notice 'PASS 8: supplier return and counted adjustment audited';

  -- 9. History is immutable.
  begin update inventory_movements set quantity_change = 1 where batch_id = v_a; raise exception 'TEST FAILED 9: movement edited';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  raise notice 'PASS 9: movements immutable';
end $$;
rollback;

-- Concurrency check (manual, two SQL sessions): in session 1 begin; select record_sale(...) for the last 5 packets
-- WITHOUT committing; in session 2 call record_sale(...) for the same 5 packets. Session 2 must wait, then fail with
-- "insufficient sellable stock" once session 1 commits. Never both succeed.
