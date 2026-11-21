# Backend-to-UI functionality map

Single source for navigation: `src/nav.ts` (menu, quick actions, badges, permissions). Routes: `src/App.tsx`.
`tests/navigation.test.ts` fails if a menu item or quick action points at a route that does not exist, if a page is orphaned,
or if role filtering drifts. The database is always the real gatekeeper; the UI only hides what would be refused.

## Pages

| Menu item (route) | Component | Reads | Writes (database function / table) | Key inputs and validation | Who (role) | Feedback |
|---|---|---|---|---|---|---|
| Dashboard `/` | `DashboardPage` | `batch_ledger`, `product_daily_sales`, `shops`, `products`, `suppliers`, `sales_transactions`, `stock_transfers`, `stock_movement_history`, on-device outbox | none | none | all members | loading, empty, offline and error states; cards link to the page that explains each figure |
| Record Sales `/sales` | `SalesPage` | `stock_positions`, products (cached for offline), `preview_fefo` | `record_sale` (atomic, FEFO under row locks, idempotent). Offline: IndexedDB outbox `pending_sales`, re-validated by the server on sync | code or barcode, whole-number quantity ≥ 1, manual batch needs reason; `domain/sales.ts` | sell: owner, admin, inventory op., sales op. Manual batch: owner/admin | confirm summary; confirmed vs "Pending synchronization" vs rejected |
| Receive Stock `/receive` | `ReceivePage` | products + `supplier_products` (cached), suppliers | `receive_delivery` (atomic, idempotent). Offline: outbox `pending` | supplier, delivery date, per row: product, storage, printed expiry ≥ delivery date, quantity ≥ 1; `domain/receipt.ts` | receive: owner, admin, inventory op. | confirm summary; confirmed vs saved-on-device vs rejected |
| Stock Transfers `/transfers` | `TransfersPage` | `stock_positions`, `storage_locations`, `batch_ledger`, `batch_storage_history` | `transfer_stock`, `verify_batch_handling` | batch+location, destination, quantity, reason; thaw/freeze rules in `domain/stockOps.ts` | transfer: owner, admin, inventory op.; into/out of quarantine and verification: owner/admin | classification message per move, error from database |
| Returns & Processing `/returns` | `ReturnsPage` | `batch_ledger`, `stock_positions`, `stock_returns`, `expiry_processing`, `storage_locations` | `record_customer_return`, `resolve_customer_return`, `record_supplier_return`, `complete_supplier_return`, `process_expiry` | batch, quantity, reason (+ decision note); customer returns always quarantined | customer return: owner, admin, inventory op., sales op.; supplier return: owner, admin, inventory op.; resolve and expiry processing: owner/admin | success or exact database error |
| Adjustments & Wastage `/adjustments` | `AdjustmentsPage` | `stock_positions`, `inventory_adjustments`, `batch_ledger` | `adjust_stock` | count or signed change, reason; `checkAdjustment` | wastage/damaged: owner, admin, inventory op.; other reasons: owner/admin | previous → new quantity shown before saving |
| Batch Ledger `/ledger` | `LedgerPage` | `batch_ledger` | `set_batch_safety` (hold, release, discard) | reason for hold/discard | view: all; actions: owner/admin | status chips, reload after action |
| Batch history `/ledger/:batchId` (opened from the ledger) | `BatchHistoryPage` | `batch_ledger`, `inventory_movements`, `batch_safety_events`, `deliveries` | none | none | all members | timeline with reconciliation check |
| Expiry Monitor `/expiry` | `ExpiryPage` | `batch_ledger`, `shops`, `product_daily_sales` | `shops` thresholds (RLS: owner/admin) | critical ≤ high ≤ moderate, 0–90 days | view: all; edit thresholds: owner/admin | estimates labelled with confidence |
| Stock Movements `/movements` | `MovementsPage` | `stock_movement_history` (read-only view) | none | filters | all members | read-only note, 1,000-row cap notice |
| Products `/products` | `ProductsPage` | `products`, `supplier_products`, `suppliers`, `next_internal_code` | `products`, `supplier_products` (RLS) | 6-digit code, unique barcode, required fields; `validation/product.ts` | view: all; edit: owner/admin | field-level errors, duplicate messages |
| Suppliers `/suppliers` | `SuppliersPage` | `suppliers`, `supplier_products`, `supplier_schedules` | `suppliers`, `supplier_products` | code, name, email format | view: all; edit: owner/admin | field-level errors |
| Supplier Schedules `/schedules` | `SchedulesPage` | `supplier_schedules`, `supplier_orders` | same tables | day 0–6, cutoff HH:MM or blank (unknown) | view: all; edit: owner/admin | field-level errors |
| Settings `/settings` | `SettingsPage` | `shops`, `list_shop_members` | `shops` timezone, `seed_initial_suppliers`, `add_shop_member`, `remove_shop_member` | timezone, member email/role | view: all; shop settings: owner/admin; team: owner | saved / error messages |


## Level 3 pages (analytics and purchasing)

| Menu item (route) | Component | Reads | Writes | Notes |
|---|---|---|---|---|
| Sales Analytics `/analytics` | `AnalyticsPage` | `sales_line_facts`, `product_daily_net_movement`, `stock_returns`, products, suppliers, `batch_ledger` | none | stock-out days marked; value and profit use recorded prices only |
| Demand Forecasting `/forecasts` | `DemandForecastPage` | `product_daily_sales`, `product_daily_net_movement`, readiness counts, `forecast_vs_actual` | `save_forecast_run` (owner/admin, append-only) | forecasts are computed in the browser by deterministic code and stored only when saved |
| Expiry-Risk Analysis `/expiry-risk` | `ExpiryRiskPage` | forecasts, `batch_ledger` | none (settings kept on the device) | batch-level FEFO simulation; suggestions never extend printed expiry |
| Data Readiness `/analytics/readiness` | `ReadinessPage` | counts from products, links, sales, movements, orders | none | caps forecast confidence |
| Order Planner `/planner` (owner/admin) | `OrderPlannerPage` | forecasts, `batch_ledger`, suppliers, `supplier_schedules`, `supplier_schedule_exceptions`, `supplier_orders`, `supplier_products`, `inventory_batches` | none: recommendations only, nothing is ordered | quantity from a day-by-day FEFO simulation with MOQ, pack size and an expiry limit |
| Supplier Performance `/supplier-performance` | `SupplierPerformancePage` | same supplier records | none | lead time, on-time rate and shelf life on receipt come from your own records |
| Supplier Schedules `/schedules` (extended) | `SchedulesPage` | adds `supplier_schedule_exceptions` | exceptions insert/delete (owner/admin RLS) | unavailable days, extra orders, cutoff overrides, occasional-route confirmation |


## Level 3 purchasing documents (phase 4)

| Menu item (route) | Component | Reads | Writes (database function) | Who |
|---|---|---|---|---|
| Proposed LPOs `/lpos` | `ProposedLposPage` | `proposed_lpo_summary` | none | owner/admin |
| Proposed LPO `/lpos/:id` and `/lpos/new` | `LpoDetailPage` | `proposed_lpos`, `proposed_lpo_items`, `lpo_status_history`, `official_lpos`, suppliers, products, `supplier_products`, shop contact | `create_proposed_lpo`, `save_proposed_lpo_draft` (drafts only), `transition_proposed_lpo` (submit, verify, return, approve, cancel), `amend_proposed_lpo` (new revision), `register_official_lpo` | prepare, submit, verify, amend, record official: owner/admin; approve and cancel a recorded LPO: owner |
| Official LPO Register `/official-lpos` | `OfficialLposPage` | `official_lpos`, suppliers, `proposed_lpo_summary` | none | owner, admin, inventory operator (read) |
| Order Planner (extended) | `OrderPlannerPage` | as before | `create_proposed_lpo` via "Create proposed LPO" (one per supplier) | owner/admin |

Rules enforced by the database: no skipped steps, every priced line before submission, only the owner approves, approved lines are never edited in place
(an amendment creates a new revision and restarts verification and approval), official quantities cannot exceed the approved quantities, official LPO numbers are unique,
and the status history is append-only. Sidebar badge on Proposed LPOs counts LPOs awaiting verification or approval.

## Live indicators (all from real records)

| Indicator | Source | Refresh |
|---|---|---|
| Expiry Monitor badge | `batch_ledger`: expired batches plus batches within the critical threshold that still hold stock | on navigation, window focus, every 60 s |
| Returns & Processing badge | `stock_returns` with status `quarantined` | same |
| Stock Transfers badge | `batch_ledger.needs_verification` | same |
| Receive Stock info badge | `supplier_schedules` (active) whose delivery weekday is today, joined to active `suppliers` | same |
| Record Sales / Receive Stock warning badges and the "n pending sync" chip | on-device outbox (IndexedDB), updated instantly on every change | event `outbox-changed` |
| Online / Offline chip | browser connectivity | instant |
| Dashboard cards | see Dashboard row | on load and Refresh |

## Quick-action console (floating +)

| Entry | Opens | Required permission |
|---|---|---|
| Record sales | `/sales` | sell |
| Receive stock | `/receive` | receive |
| Transfer stock | `/transfers` | transfer |
| Process returns | `/returns` | customer_return |
| Record wastage | `/adjustments` | wastage |

The console is hidden on `/sales` and `/receive`, which have their own sticky action bar. Entries a role cannot use are not shown.

## Workflows checked against the pages

- Receiving: Dashboard (deliveries-expected-today banner) → Receive Stock → supplier → multi-row → confirm → `receive_delivery` → Batch Ledger.
- Sales: Quick console → Record Sales → scan → batches (FEFO preview from `preview_fefo`) → confirm → `record_sale` → ledger and dashboard.
- Expiry: Dashboard "Needs attention" or Expiry badge → Expiry Monitor → Batch Ledger → History → authorised action (hold/discard on the ledger, expiry processing under Returns).

## Not built (not shown as available)

GRN reconciliation against official LPOs, AI Analyst, purchasing and inventory reports, notifications, backup and restore.
They have no menu entry or button, so nothing in the interface pretends to do them.
