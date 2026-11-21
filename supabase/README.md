# Supabase migrations — Sausage Stock Manager (Level 1)

STATUS: written but NOT yet executed against a live Postgres. Apply to a fresh Supabase project and report any error.

## Apply
1. Create a Supabase project. Auth > Providers: enable Email; for a single-owner shop, disable public sign-ups after creating your account.
2. SQL Editor: run 0001 → 0010 in order (or `supabase db push` with the Supabase CLI).
3. Auth > Users > Add user (your owner email + password).
4. Sign in to the app once; first-run calls `select bootstrap_shop('Your shop name')`, which makes you owner.
5. Optional: `select seed_initial_suppliers('<shop id>');` creates the three suppliers with the known schedules.
6. Set the shop's timezone (`update shops set timezone = 'Region/City'`) — expiry status uses it. Default is UTC.

## Integrity model
- No stored stock balance. Remaining = SUM(inventory_movements) (see view `batch_ledger`).
- inventory_movements is append-only; batch balance can never go negative.
- `receive_delivery(...)` writes delivery + batches + receipt movements in ONE transaction and is idempotent on `idempotency_key` (generate one UUID per receiving form, reuse on retry).
- Printed expiry is stored as entered. The function rejects expiry < delivery date, production > expiry, qty <= 0.
- Status `expired` = printed date is before today; `eligible_for_sale` does not certify storage history.

## Client call
supabase.rpc('receive_delivery', { p_shop_id, p_idempotency_key, p_supplier_id, p_delivery_date, p_delivery_note_ref, p_notes, p_rows })


## Level 2 (migrations 0007-0010)
Apply **each file on its own, in order** (0007 adds enum values and must be committed before 0008 uses them; the Supabase CLI does this for you).
- 0007 enums: inventory_operator / sales_operator roles, new movement types, `recalled` safety status.
- 0008 foundation: storage locations (Chiller, Freezer, Return-processing freezer created for every shop), location-aware movements
  (existing movements are backfilled once with their default location), batch handling fields, storage history, permissions
  (`has_permission`), staff management functions, `stock_positions` and the rebuilt `batch_ledger` view.
  From here all stock writes go through database functions; direct client inserts into stock tables are removed.
- 0009 sales: `record_sale` (server-side FEFO under row locks, idempotent, atomic), `preview_fefo`, `product_daily_sales`.
- 0010: `transfer_stock`, `verify_batch_handling`, customer/supplier returns, `process_expiry`, `adjust_stock`, `stock_movement_history`.
Not yet executed against Postgres. After applying, edit and run `tests/level2_check.sql`.

Roles: owner/admin = everything. inventory_operator = receive, transfers (not into/out of quarantine), wastage, supplier and customer returns.
sales_operator = sell and record customer returns (always quarantined). Manual batch choice, adjustments, expiry processing,
quarantine release and batch hold/discard need owner/admin. Add staff with `add_shop_member(shop, email, role)` after creating their account in Supabase Auth.

Known design limits: thaw rules and approved use-by deadlines apply to a whole batch (conservative: never later than permitted).
The Settings page from Level 1 must keep critical <= high <= warning days (enforced by the database).

## Level 3 (migration 0011)
Apply `0011_level3_prerequisites.sql` after 0010, as its own query. It adds price/cost snapshots for new sales, `sales_line_facts` and `product_daily_net_movement`. Nothing existing is rewritten.
Apply `0012_forecast_storage.sql` after 0011 (own query): saved forecast runs, `save_forecast_run()`, view `forecast_vs_actual`.
Apply `0013_procurement_foundation.sql` after 0012 (own query): `supplier_schedule_exceptions` (unavailable days, extra orders, cutoff overrides, route confirmation) and `supplier_products.pack_multiple`.
Apply `0014_proposed_lpos.sql` after 0013 (own query): proposed LPOs, revisions, status history, official LPO register, shop address/phone/email. Then edit and run `tests/lpo_check.sql` (rolled back).
