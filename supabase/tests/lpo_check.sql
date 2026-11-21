-- Manual check of the proposed-LPO workflow (migration 0014). NOT yet executed by the author.
-- Replace <USER_UUID> (the shop OWNER), <SHOP_UUID>, <SUPPLIER_UUID>, <PRODUCT_UUID> (active, with an active supplier_products row for that supplier).
-- Everything is rolled back at the end.
begin;
select set_config('request.jwt.claims', json_build_object('sub', '<USER_UUID>', 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  v_shop uuid := '<SHOP_UUID>'; v_sup uuid := '<SUPPLIER_UUID>'; v_prod uuid := '<PRODUCT_UUID>';
  v_key uuid := gen_random_uuid(); v_r jsonb; v_id uuid; v_r2 jsonb; v_n integer; v_rev integer; v_status text;
  items jsonb := jsonb_build_array(jsonb_build_object('product_id', '<PRODUCT_UUID>', 'quantity', 20, 'unit_price', 100, 'justification', 'test'));
begin
  -- 1. Create: numbered, draft; same key again returns the same LPO.
  v_r := create_proposed_lpo(v_shop, v_key, v_sup, current_date, current_date + 3, 'test', null, 0, 'manual', items);
  v_id := (v_r ->> 'id')::uuid;
  v_r2 := create_proposed_lpo(v_shop, v_key, v_sup, current_date, current_date + 3, 'test', null, 0, 'manual', items);
  if not (v_r2 ->> 'duplicate')::boolean or (v_r2 ->> 'id')::uuid <> v_id then raise exception 'TEST FAILED 1: duplicate create'; end if;
  raise notice 'PASS 1: created % and a retry returned the same LPO', v_r ->> 'lpo_number';

  -- 2. Steps cannot be skipped.
  begin perform transition_proposed_lpo(v_id, 'approved', null); raise exception 'TEST FAILED 2: draft approved directly';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  raise notice 'PASS 2: draft cannot jump to approved';

  -- 3. A line with no price blocks submission.
  perform save_proposed_lpo_draft(v_id, v_sup, current_date, current_date + 3, 'test', null, 0, null,
    jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 20)));
  begin perform transition_proposed_lpo(v_id, 'pending', null); raise exception 'TEST FAILED 3: unpriced LPO submitted';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  perform save_proposed_lpo_draft(v_id, v_sup, current_date, current_date + 3, 'test', null, 0, null, items);
  raise notice 'PASS 3: submission needs every unit price';

  -- 4. Submit, verify, approve (owner). Each step is in the history.
  perform transition_proposed_lpo(v_id, 'pending', null);
  perform transition_proposed_lpo(v_id, 'verified', null);
  perform transition_proposed_lpo(v_id, 'approved', null);
  select count(*) into v_n from lpo_status_history where lpo_id = v_id;
  if v_n <> 4 then raise exception 'TEST FAILED 4: expected 4 history rows, got %', v_n; end if;
  raise notice 'PASS 4: submitted, verified and approved with a history row each';

  -- 5. Approved lines can no longer be edited directly.
  begin perform save_proposed_lpo_draft(v_id, v_sup, current_date, null, null, null, 0, null, items); raise exception 'TEST FAILED 5: approved LPO edited';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  raise notice 'PASS 5: approved LPO cannot be edited in place';

  -- 6. Amendment: new revision, old lines kept, back to pending, reason required.
  begin perform amend_proposed_lpo(v_id, '', null, 0, null, items); raise exception 'TEST FAILED 6a: amended without a reason';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  v_rev := amend_proposed_lpo(v_id, 'quantity change', current_date + 4, 0, null,
    jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 30, 'unit_price', 100)));
  select status into v_status from proposed_lpos where id = v_id;
  select count(*) into v_n from proposed_lpo_items where lpo_id = v_id;
  if v_rev <> 2 or v_status <> 'pending' or v_n <> 2 then raise exception 'TEST FAILED 6: rev %, status %, item rows %', v_rev, v_status, v_n; end if;
  raise notice 'PASS 6: amendment made revision 2, old revision kept, approval restarted';

  -- 7. Re-approve, then register the official LPO: not above the approved quantity; duplicate number refused.
  perform transition_proposed_lpo(v_id, 'verified', null);
  perform transition_proposed_lpo(v_id, 'approved', null);
  begin perform register_official_lpo(v_id, 'OFF-TEST-1', current_date, 3000, 'file 1', null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 31, 'unit_price', 100)));
    raise exception 'TEST FAILED 7a: official quantity above approval accepted';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  v_r := register_official_lpo(v_id, 'OFF-TEST-1', current_date, 3200, 'file 1', null, jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 30, 'unit_price', 100)));
  if not (v_r ->> 'total_mismatch')::boolean then raise exception 'TEST FAILED 7b: stated total mismatch not flagged'; end if;
  select status into v_status from proposed_lpos where id = v_id;
  if v_status <> 'official_recorded' then raise exception 'TEST FAILED 7: status %', v_status; end if;
  raise notice 'PASS 7: official LPO recorded separately, mismatch flagged, proposal status updated';

  -- 8. History is append-only.
  begin update lpo_status_history set note = 'x' where lpo_id = v_id; raise exception 'TEST FAILED 8: history edited';
  exception when others then if sqlerrm like 'TEST FAILED%' then raise; end if; end;
  raise notice 'PASS 8: history cannot be rewritten';
end $$;
rollback;
-- Role checks (manual): sign in as an ADMIN and confirm transition_proposed_lpo(..., ''approved'') is refused ("only the owner can approve"),
-- and as an inventory/sales operator confirm create_proposed_lpo and every transition are refused ("forbidden").
