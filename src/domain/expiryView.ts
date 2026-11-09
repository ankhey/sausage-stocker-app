import type { LedgerRow } from './ledger';
import {
  CATEGORY_LABEL, daysBetween, DailySale, DemandEstimate, estimateDemand, estimateExpiryRisk, expiryCategory,
  ExpiryCategory, RiskResult, Thresholds
} from './expiry';

export interface ExpiryRow {
  batchId: string; productId: string; productCode: string; productName: string; productCategory: 'cooked' | 'uncooked';
  supplierId: string; supplierName: string; storage: 'chilled' | 'frozen'; batchNumber: string | null;
  quantityRemaining: number; sellableQuantity: number; printedExpiry: string; effectiveExpiry: string;
  daysLeft: number; category: ExpiryCategory; batchStatus: string; eligible: boolean; risk: RiskResult | null;
}

/**
 * Builds the expiry-management rows. Risk is only estimated for stock that is sellable right now; stock that is
 * expired, held, recalled, unverified or quarantined is shown but never counted as sellable.
 */
export function buildExpiryRows(
  ledger: LedgerRow[], sales: Record<string, DailySale[]>, thresholds: Thresholds, today: string
): { rows: ExpiryRow[]; demand: Record<string, DemandEstimate> } {
  const stock = ledger.filter((r) => r.quantity_remaining > 0 && r.batch_status !== 'discarded');
  const firstStock: Record<string, string> = {};
  for (const r of ledger) if (!firstStock[r.product_id] || r.delivery_date < firstStock[r.product_id]) firstStock[r.product_id] = r.delivery_date;

  const demand: Record<string, DemandEstimate> = {};
  const base: ExpiryRow[] = stock.map((r) => {
    const effective = r.effective_expiry ?? r.printed_expiry_date;
    const daysLeft = daysBetween(today, effective);
    return {
      batchId: r.batch_id, productId: r.product_id, productCode: r.product_code, productName: r.product_name,
      productCategory: r.category, supplierId: r.supplier_id, supplierName: r.supplier_name, storage: r.storage_condition,
      batchNumber: r.supplier_batch_number, quantityRemaining: r.quantity_remaining,
      sellableQuantity: r.sellable_quantity ?? r.quantity_remaining, printedExpiry: r.printed_expiry_date,
      effectiveExpiry: effective, daysLeft, category: expiryCategory(daysLeft, thresholds), batchStatus: r.batch_status,
      eligible: r.eligible_for_sale, risk: null
    };
  });

  const byProduct = new Map<string, ExpiryRow[]>();
  for (const r of base) {
    if (!r.eligible && r.daysLeft >= 0) continue;           // in-date but not sellable now: no sale-through estimate
    const list = byProduct.get(r.productId) ?? [];
    list.push(r); byProduct.set(r.productId, list);
  }
  for (const [pid, list] of byProduct) {
    const d = estimateDemand(sales[pid] ?? [], today, firstStock[pid] ?? null);
    demand[pid] = d;
    const results = estimateExpiryRisk(list.map((r) => ({ id: r.batchId, quantity: r.eligible ? r.sellableQuantity : r.quantityRemaining, daysLeft: r.daysLeft })), d);
    for (const res of results) { const row = list.find((x) => x.batchId === res.id); if (row) row.risk = res; }
  }
  base.sort((a, b) => a.daysLeft - b.daysLeft || a.productName.localeCompare(b.productName));
  return { rows: base, demand };
}

export interface ExpiryFilters { supplierId: string; productId: string; category: string; storage: string; expiryCategory: string; status: string }
export const emptyExpiryFilters: ExpiryFilters = { supplierId: '', productId: '', category: '', storage: '', expiryCategory: '', status: '' };

export const filterExpiryRows = (rows: ExpiryRow[], f: ExpiryFilters) =>
  rows.filter((r) => (!f.supplierId || r.supplierId === f.supplierId) && (!f.productId || r.productId === f.productId) &&
    (!f.category || r.productCategory === f.category) && (!f.storage || r.storage === f.storage) &&
    (!f.expiryCategory || r.category === f.expiryCategory) && (!f.status || r.batchStatus === f.status));

export const summarize = (rows: ExpiryRow[]) => {
  const out: Record<ExpiryCategory, number> = { expired: 0, critical: 0, high: 0, moderate: 0, normal: 0 };
  for (const r of rows) out[r.category]++;
  return out;
};
export { CATEGORY_LABEL };
