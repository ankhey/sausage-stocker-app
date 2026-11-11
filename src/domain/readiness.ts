/** Data-readiness gate for forecasting and purchasing (Level 3). Pure: takes counts, returns an honest assessment. */

export type ReadinessStatus = 'verified' | 'incomplete' | 'missing' | 'unreliable';
export type ConfidenceCap = 'none' | 'low' | 'medium' | 'high';

export interface ReadinessStats {
  activeProducts: number; productsWithSupplier: number; productsWithSellingPrice: number;
  supplierProducts: number; supplierProductsWithCost: number; inconsistentPrices: number;
  batches: number;
  salesDays: number;            // distinct days with at least one sale
  historyDays: number;          // calendar days from the first sale to today
  salesItems: number; salesItemsWithPrice: number;
  movementProductDays: number;  // product-days with stock movements (availability can be derived from these)
  activeSuppliers: number; suppliersWithSchedule: number;
  completedOrders: number;      // supplier_orders with an actual arrival date
}

export interface ReadinessItem { id: string; label: string; status: ReadinessStatus; detail: string; impact: string }
export interface Readiness { items: ReadinessItem[]; forecastCap: ConfidenceCap; summary: string }

const pct = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 100));

export function assessReadiness(s: ReadinessStats): Readiness {
  const items: ReadinessItem[] = [];
  const add = (id: string, label: string, status: ReadinessStatus, detail: string, impact: string) => items.push({ id, label, status, detail, impact });

  add('catalogue', 'Product catalogue',
    s.activeProducts > 0 ? 'verified' : 'missing',
    s.activeProducts > 0 ? `${s.activeProducts} active product(s) registered.` : 'No active products registered.',
    'Forecasts are per product, so products must exist first.');

  add('links', 'Product-to-supplier relationships',
    s.activeProducts === 0 ? 'missing' : s.productsWithSupplier === s.activeProducts ? 'verified' : s.productsWithSupplier === 0 ? 'missing' : 'incomplete',
    `${s.productsWithSupplier} of ${s.activeProducts} active products are linked to a supplier.`,
    'Purchasing can only recommend a supplier for a linked product.');

  const sales: ReadinessStatus = s.salesDays === 0 ? 'missing' : s.salesDays < 14 ? 'incomplete' : 'verified';
  add('sales', 'Historical sales transactions', sales,
    s.salesDays === 0 ? 'No completed sales recorded yet.' : `${s.salesDays} day(s) with sales over ${s.historyDays} day(s) of history.`,
    s.salesDays === 0 ? 'No forecast is possible.' : s.salesDays < 14 ? 'Too little history for weekday patterns: forecasts are a low-confidence baseline.'
      : s.salesDays < 56 ? 'Enough for a basic forecast; weekday patterns are still uncertain.' : 'Enough for weekday patterns and trends.');

  add('batches', 'Batch-level stock and printed expiry dates', s.batches > 0 ? 'verified' : 'missing',
    s.batches > 0 ? `${s.batches} batch(es) recorded. Printed expiry is mandatory on every receipt.` : 'No batches received yet.',
    'Expiry prediction simulates sales against these batches.');

  add('availability', 'Stock availability / stock-out history',
    s.movementProductDays === 0 ? 'missing' : 'incomplete',
    s.movementProductDays === 0 ? 'No stock movements recorded.'
      : `Derived from ${s.movementProductDays} product-day(s) of movements. Expired or held stock still counts as on hand, so some stock-outs go undetected.`,
    'Zero-sales days at zero stock are treated as possibly demand-censored, not as zero demand.');

  const sched: ReadinessStatus = s.activeSuppliers === 0 ? 'missing' : s.suppliersWithSchedule === s.activeSuppliers ? 'verified' : s.suppliersWithSchedule === 0 ? 'missing' : 'incomplete';
  add('schedules', 'Supplier order schedules', sched,
    `${s.suppliersWithSchedule} of ${s.activeSuppliers} active suppliers have a registered schedule. A supplier with no fixed day (such as Supplier 2) must rely on order history.`,
    'Order timing needs a schedule or a delivery history.');

  add('deliveries', 'Actual supplier delivery history (order date, promised, arrived)',
    s.completedOrders === 0 ? 'missing' : s.completedOrders < 5 ? 'incomplete' : 'verified',
    `${s.completedOrders} order record(s) with an actual arrival date.`,
    s.completedOrders < 5 ? 'Lead times cannot be learned yet; delivery windows will be marked low confidence.' : 'Lead times can be estimated from real arrivals.');

  add('costs', 'Purchase prices',
    s.supplierProducts === 0 ? 'missing' : s.supplierProductsWithCost === s.supplierProducts ? 'verified' : s.supplierProductsWithCost === 0 ? 'missing' : 'incomplete',
    `${s.supplierProductsWithCost} of ${s.supplierProducts} supplier-product links have a purchase cost.`,
    'Order values and supplier cost comparison need these.');

  add('prices', 'Selling prices',
    s.activeProducts === 0 ? 'missing' : s.productsWithSellingPrice === s.activeProducts ? 'verified' : s.productsWithSellingPrice === 0 ? 'missing' : 'incomplete',
    `${s.productsWithSellingPrice} of ${s.activeProducts} active products have a selling price.`,
    'Needed for sales value and gross-profit estimates.');

  add('snapshots', 'Price recorded at time of sale',
    s.salesItems === 0 ? 'missing' : s.salesItemsWithPrice === s.salesItems ? 'verified' : 'incomplete',
    s.salesItems === 0 ? 'No sales yet.' : `${s.salesItemsWithPrice} of ${s.salesItems} sale lines have a recorded price (${pct(s.salesItemsWithPrice, s.salesItems)}%). Sales made before this feature have no price at the time.`,
    'Gross profit uses recorded prices only, never today\'s price.');

  add('consistency', 'Price consistency',
    s.inconsistentPrices > 0 ? 'unreliable' : s.supplierProducts === 0 ? 'missing' : 'verified',
    s.inconsistentPrices > 0 ? `${s.inconsistentPrices} product(s) have a purchase cost at or above the selling price. Check these entries.` : 'No purchase cost above its selling price was found.',
    'Inconsistent prices make margin and supplier comparisons misleading.');

  add('orders', 'Confirmed outstanding purchase orders', 'missing',
    'The purchase-order / LPO module is not built yet, so incoming stock cannot be counted.',
    'Until then, purchasing advice must ignore stock that is on order.');
  add('promotions', 'Promotions', 'missing', 'Promotions are not recorded.', 'Promotion-driven spikes cannot be separated from normal demand.');
  add('lifecycle', 'Product introduction / discontinuation dates', 'incomplete',
    'Only the active flag and the registration date are stored.', 'A product\'s first sale or first receipt is used as its start.');

  let cap: ConfidenceCap = 'high';
  if (s.activeProducts === 0 || s.salesDays === 0) cap = 'none';
  else if (s.salesDays < 14) cap = 'low';
  else if (s.salesDays < 56 || s.historyDays < 56 || s.movementProductDays === 0) cap = 'medium';
  if (s.inconsistentPrices > 0 && cap === 'high') cap = 'medium';

  const summary = cap === 'none' ? 'Not ready: there are no completed sales, so no forecast can be produced.'
    : cap === 'low' ? 'Limited readiness: forecasts will be a transparent low-confidence baseline.'
    : cap === 'medium' ? 'Partly ready: forecasts are usable but capped at medium confidence.'
    : 'Ready: enough history for high-confidence forecasts where each product has its own data.';
  return { items, forecastCap: cap, summary };
}
