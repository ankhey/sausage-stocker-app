import type { Product } from '../types/db';
import { uid } from './receipt';

/** One batch held in one storage location (a row of the database view stock_positions). */
export interface Position {
  batch_id: string; product_id: string; location_id: string; location_name: string;
  supplier_name: string; supplier_batch_number: string | null; product_code?: string; product_name?: string;
  delivery_date: string; received_at: string; printed_expiry_date: string; effective_expiry: string;
  quantity: number; sale_eligible: boolean; ineligible_reason: string | null;
}
export interface Allocation {
  batchId: string; locationId: string; locationName: string; batchNumber: string | null; expiry: string; quantity: number;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** FEFO order, identical to the database function: earliest expiry, then earliest received. */
export const compareFefo = (a: Position, b: Position) =>
  cmp(a.effective_expiry, b.effective_expiry) || cmp(a.delivery_date, b.delivery_date) ||
  cmp(a.received_at, b.received_at) || cmp(a.batch_id, b.batch_id) || cmp(a.location_id, b.location_id);

export const eligiblePositions = (positions: Position[], productId: string) =>
  positions.filter((p) => p.product_id === productId && p.sale_eligible && p.quantity > 0).sort(compareFefo);

export const unavailableQuantity = (positions: Position[], productId: string) =>
  positions.filter((p) => p.product_id === productId && !p.sale_eligible).reduce((a, p) => a + p.quantity, 0);

const toAlloc = (p: Position, quantity: number): Allocation => ({
  batchId: p.batch_id, locationId: p.location_id, locationName: p.location_name,
  batchNumber: p.supplier_batch_number, expiry: p.effective_expiry, quantity
});

/** Client-side PREVIEW of what the server will do. The server recomputes the real allocation. */
export function fefoAllocate(positions: Position[], productId: string, qty: number): { allocations: Allocation[]; shortfall: number } {
  let remaining = qty;
  const allocations: Allocation[] = [];
  for (const p of eligiblePositions(positions, productId)) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, p.quantity);
    allocations.push(toAlloc(p, take));
    remaining -= take;
  }
  return { allocations, shortfall: Math.max(remaining, 0) };
}

/** Removes sold packets from a copy of the positions (used to keep offline stock figures honest). */
export function applyAllocations(positions: Position[], allocations: Allocation[]): Position[] {
  const sold = new Map(allocations.map((a) => [`${a.batchId}|${a.locationId}`, a.quantity]));
  return positions
    .map((p) => ({ ...p, quantity: p.quantity - (sold.get(`${p.batch_id}|${p.location_id}`) ?? 0) }))
    .filter((p) => p.quantity > 0);
}

// ----- sale rows ---------------------------------------------------------------------------------
export interface SaleRow {
  key: string; code: string; productId: string | null; qty: string;
  manual: boolean; manualQty: Record<string, string>; reason: string;   // manualQty key = `${batchId}|${locationId}`
}
export interface SaleDraft { idempotencyKey: string; reference: string; notes: string; rows: SaleRow[] }

export const newSaleRow = (): SaleRow => ({ key: uid(), code: '', productId: null, qty: '', manual: false, manualQty: {}, reason: '' });
export const freshSaleDraft = (): SaleDraft => ({ idempotencyKey: uid(), reference: '', notes: '', rows: [newSaleRow()] });

export interface SaleRowCheck {
  errors: string[]; warnings: string[]; available: number; unavailable: number; allocations: Allocation[];
}

export function checkSaleRow(
  r: SaleRow, ctx: { product: Pick<Product, 'active'> | null; positions: Position[]; canOverride: boolean }
): SaleRowCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  let allocations: Allocation[] = [];
  const pid = r.productId;
  const available = pid ? eligiblePositions(ctx.positions, pid).reduce((a, p) => a + p.quantity, 0) : 0;
  const unavailable = pid ? unavailableQuantity(ctx.positions, pid) : 0;

  if (!pid || !ctx.product) { errors.push('Product not found. Sales cannot be recorded for an unregistered product.'); return { errors, warnings, available, unavailable, allocations }; }
  if (!ctx.product.active) errors.push('Product is inactive.');

  const qtyOk = /^\d+$/.test(r.qty.trim()) && Number(r.qty) >= 1 && Number(r.qty) <= 1_000_000;
  const qty = qtyOk ? Number(r.qty) : 0;
  if (!qtyOk) errors.push('Enter the number of packets sold (a whole number, 1 or more).');

  if (r.manual) {
    if (!ctx.canOverride) errors.push('Only an owner or admin can choose the batch manually.');
    if (!r.reason.trim()) errors.push('A reason is required when choosing the batch manually.');
    let total = 0;
    for (const p of eligiblePositions(ctx.positions, pid)) {
      const raw = (r.manualQty[`${p.batch_id}|${p.location_id}`] ?? '').trim();
      if (raw === '' || raw === '0') continue;
      if (!/^\d+$/.test(raw)) { errors.push('Batch quantities must be whole numbers.'); continue; }
      const n = Number(raw);
      if (n > p.quantity) errors.push(`Batch ${p.supplier_batch_number ?? '(no number)'} has only ${p.quantity} packets.`);
      total += n;
      allocations.push(toAlloc(p, n));
    }
    if (qtyOk && total !== qty) errors.push(`Chosen batch quantities add up to ${total}, but ${qty} packets are being sold.`);
  } else if (qtyOk) {
    const r2 = fefoAllocate(ctx.positions, pid, qty);
    allocations = r2.allocations;
    if (r2.shortfall > 0) {
      errors.push(available === 0
        ? 'No sellable stock for this product.'
        : `Only ${available} packets can be sold; ${qty} requested.`);
    }
  }
  if (unavailable > 0) warnings.push(`${unavailable} more packet(s) of this product exist but cannot be sold (expired, held, recalled, unverified or quarantined).`);
  return { errors, warnings, available, unavailable, allocations };
}

/** Merges plain rows for the same product (one scan per packet is normal). Manual rows are never merged. */
export function mergeSaleRows(rows: SaleRow[]): { rows: SaleRow[]; conflicts: string[] } {
  const out: SaleRow[] = [];
  const byProduct = new Map<string, SaleRow>();
  const conflicts: string[] = [];
  for (const r of rows) {
    if (!r.productId) { out.push(r); continue; }
    const first = byProduct.get(r.productId);
    if (!first) { byProduct.set(r.productId, { ...r }); out.push(byProduct.get(r.productId) as SaleRow); continue; }
    if (first.manual || r.manual) { conflicts.push(r.productId); out.push(r); continue; }
    first.qty = String((/^\d+$/.test(first.qty) ? Number(first.qty) : 0) + (/^\d+$/.test(r.qty) ? Number(r.qty) : 0));
  }
  return { rows: out, conflicts };
}

export interface SalePayload {
  p_shop_id: string; p_idempotency_key: string; p_occurred_at: string;
  p_reference: string | null; p_notes: string | null;
  p_items: { product_id: string; quantity: number;
    overrides?: { batch_id: string; location_id: string; quantity: number }[]; override_reason?: string }[];
}

export function buildSalePayload(shopId: string, d: SaleDraft, rows: SaleRow[], checks: SaleRowCheck[], occurredAt = new Date()): SalePayload {
  return {
    p_shop_id: shopId, p_idempotency_key: d.idempotencyKey, p_occurred_at: occurredAt.toISOString(),
    p_reference: d.reference.trim() || null, p_notes: d.notes.trim() || null,
    p_items: rows.map((r, i) => {
      const item: SalePayload['p_items'][number] = { product_id: r.productId as string, quantity: Number(r.qty) };
      if (r.manual) {
        item.overrides = checks[i].allocations.map((a) => ({ batch_id: a.batchId, location_id: a.locationId, quantity: a.quantity }));
        item.override_reason = r.reason.trim();
      }
      return item;
    })
  };
}
