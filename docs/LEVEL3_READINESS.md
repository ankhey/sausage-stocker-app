# Level 3: dependency and data-readiness report (phase 1)

Method: static inspection of migrations 0001-0010 and the source tree, then the live checks on the **Data Readiness** page
(`/analytics/readiness`), which reads the shop's actual records. Status words follow the Level 3 brief.

## Level 1 / Level 2 prerequisites

| Needed by Level 3 | Present? | Notes |
|---|---|---|
| Product catalogue, six-digit codes, barcodes | Yes (L1) | |
| Product-to-supplier links, purchase cost, minimum order quantity | Yes (L1) | `supplier_products`. Packet size is free text (no pack multiples). |
| Batch ledger with printed expiry, storage, status | Yes (L1/L2) | |
| FEFO sales, per-batch allocations | Yes (L2, migration 0009) | `sales_batch_allocations` records the source batch and supplier. |
| Storage locations, quarantine, thaw rules | Yes (L2) | |
| Supplier order schedules | Yes (L1) | No exceptions, no availability confirmation yet. |
| Manual order log (order, promised, actual arrival) | Partly (L1) | `supplier_orders` is not linked to deliveries or any order document. |
| **Price at time of sale** | **No** | Fixed in 0011 for new sales: price and batch cost are snapshotted. Older sales stay unpriced. |
| **Stock availability / stock-out history** | **No** | Derived in 0011 from movements (`product_daily_net_movement`); a lower bound, not exact. |
| Sales cancellations or voids | No | Sales are immutable; nothing can be cancelled. Customer returns exist and are reported separately. |
| Promotions | No | Not recorded. |
| Product introduction / discontinuation dates | Partly | Active flag and registration date only. |
| Purchase orders, LPOs, GRNs | No | The whole procurement module is later in Level 3. |
| Forecast, accuracy, supplier-performance tables | No | Later phases. |

## Added in this phase (migration 0011)
- `unit_price` on sale lines and `unit_cost` on allocations (snapshots; NULL for earlier sales, never back-filled).
- View `sales_line_facts`: one row per batch allocation with supplier, category and storage.
- View `product_daily_net_movement`: daily net saleable movement per product.
- No existing rows are rewritten and no existing table is dropped.

## Forecast confidence gate (implemented in `domain/readiness.ts`, tested)
| Condition | Highest confidence allowed |
|---|---|
| No active products or no completed sales | none |
| Fewer than 14 days with sales | low (transparent baseline) |
| 14-55 days with sales, or no movement history | medium |
| 56+ days of sales and history, availability derivable, no price inconsistencies | high |

## Honest limits of the derived data
- Expired or held stock still counts as "on hand" in the stock-out derivation, so some real stock-outs go undetected.
- An offline sale's movement is dated when it synchronised; its sale record keeps the real time.
- No data of any kind is invented: where a record does not exist the page says Missing.

## Phase 2 additions (migration 0012)
- `forecast_runs` / `forecast_items`: append-only saved forecasts with data period, as-of date and calculation version (`fc-1.0`).
- `save_forecast_run()` (owner/admin, idempotent) and the view `forecast_vs_actual` (the latest forecast made before each day vs what sold).
- Forecast engine: `domain/forecast.ts` (flat average under 14 usable days, weighted average 14-27, smoothing with weekday factors from 28,
  damped trend from 42; stock-out days excluded; MAE, bias, WAPE and a rolling backtest; confidence capped by the readiness gate).
- Batch expiry simulation: `domain/batchSim.ts` (FEFO against forecast demand with low/high range, value at risk at purchase cost, configurable classes).

## Phase 3 additions (migration 0013)
- `supplier_schedule_exceptions` and `supplier_products.pack_multiple`.
- `domain/schedule.ts`, `domain/supplierPerformance.ts`, `domain/purchasing.ts` (all pure and tested).
- Still missing for full procurement: confirmed purchase orders (so incoming stock is not yet counted), fulfilment and short-delivery data (needs GRNs).

## Phase 4 additions (migration 0014)
- Tables: `proposed_lpos`, `proposed_lpo_items` (per revision), `lpo_status_history` (append-only), `official_lpos`, `official_lpo_items`; view `proposed_lpo_summary`.
- Chain implemented: Proposed LPO -> approved -> official LPO recorded. Still to build: official LPO -> GRN -> actual batch receipts (the receiving workflow already exists and is idempotent).
