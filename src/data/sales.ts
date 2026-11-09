import { supabase } from '../lib/supabase';
import { toAppError } from '../lib/errors';
import {
  enqueueSale, getCache, listPendingSales, markSaleRejected, markSaleSynced, putCache
} from '../lib/idb';
import type { Allocation, Position, SalePayload } from '../domain/sales';

const COLS = 'product_code, product_name, batch_id, product_id, location_id, location_name, supplier_name, supplier_batch_number, delivery_date, received_at, printed_expiry_date, effective_expiry, quantity, sale_eligible, ineligible_reason';

export interface PositionsResult { positions: Position[]; loadedAt: string; fromCache: boolean }

/** Current stock by batch and location. Falls back to the last copy on this device when offline (it may be stale). */
export async function loadPositions(shopId: string): Promise<PositionsResult> {
  try {
    const { data, error } = await supabase.from('stock_positions').select(COLS).limit(5000);
    if (error) throw error;
    const fresh = { positions: data as Position[], loadedAt: new Date().toISOString() };
    putCache(`${shopId}:positions`, fresh).catch(() => undefined);
    return { ...fresh, fromCache: false };
  } catch (e) {
    const ae = toAppError(e);
    if (ae.offline) {
      const c = await getCache<{ positions: Position[]; loadedAt: string }>(`${shopId}:positions`).catch(() => null);
      if (c) return { ...c, fromCache: true };
    }
    throw ae;
  }
}

/** The database's own FEFO plan for a line (read-only; record_sale recomputes it when you confirm). */
export async function previewFefo(shopId: string, productId: string, quantity: number): Promise<{ allocations: Allocation[]; shortfall: number }> {
  const { data, error } = await supabase.rpc('preview_fefo', { p_shop_id: shopId, p_product_id: productId, p_quantity: quantity });
  if (error) throw toAppError(error);
  const rows = (data ?? []) as { batch_id: string; location_id: string; location_name: string; supplier_batch_number: string | null; effective_expiry: string; take: number }[];
  const allocations = rows.map((r) => ({
    batchId: r.batch_id, locationId: r.location_id, locationName: r.location_name,
    batchNumber: r.supplier_batch_number, expiry: r.effective_expiry, quantity: r.take
  }));
  return { allocations, shortfall: Math.max(quantity - allocations.reduce((a, x) => a + x.quantity, 0), 0) };
}

export interface SaleResult {
  duplicate: boolean; transaction_id: string; total_packets: number;
  items: { product_id: string; quantity: number; allocations: { batch_id: string; location_id: string; quantity: number; expiry: string; mode: string }[] }[];
}
export async function sendSale(payload: SalePayload): Promise<SaleResult> {
  const { data, error } = await supabase.rpc('record_sale', payload);
  if (error) throw toAppError(error);
  return data as SaleResult;
}

/**
 * confirmed: the database accepted and deducted the stock (server-confirmed).
 * queued:    kept ONLY on this device as "Pending synchronization"; no stock has been deducted yet.
 * rejected:  the database refused it; nothing was recorded.
 */
export type SaleOutcome =
  | { kind: 'confirmed'; result: SaleResult }
  | { kind: 'queued'; reason: string }
  | { kind: 'rejected'; message: string };

export interface SaleDeps { send: (p: SalePayload) => Promise<SaleResult>; isOnline: () => boolean }
const defaultDeps: SaleDeps = { send: sendSale, isOnline: () => navigator.onLine };

export async function submitSale(payload: SalePayload, summary: string, deps: SaleDeps = defaultDeps): Promise<SaleOutcome> {
  const queue = (reason: string) =>
    enqueueSale({ idempotencyKey: payload.p_idempotency_key, payload, summary, createdAt: new Date().toISOString(), status: 'pending' })
      .then((): SaleOutcome => ({ kind: 'queued', reason }));
  if (!deps.isOnline()) return queue('You are offline.');
  try {
    return { kind: 'confirmed', result: await deps.send(payload) };
  } catch (e) {
    const ae = toAppError(e);
    if (ae.retryable) return queue(ae.offline
      ? 'The connection failed, so it is not known whether the server received it. Retrying is safe.'
      : ae.message);
    return { kind: 'rejected', message: ae.message };
  }
}

export interface SaleRetrySummary { synced: number; alreadySynced: number; rejected: number; stillPending: number }

/**
 * Explicit synchronisation. The server re-runs FEFO against CURRENT stock, so a sale recorded offline against
 * stale figures is re-allocated or refused, never blindly applied. A refused sale is kept and clearly flagged.
 */
export async function retryPendingSales(deps: SaleDeps = defaultDeps): Promise<SaleRetrySummary> {
  const s: SaleRetrySummary = { synced: 0, alreadySynced: 0, rejected: 0, stillPending: 0 };
  const items = (await listPendingSales()).filter((p) => p.status === 'pending');
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    try {
      const r = await deps.send(item.payload);
      await markSaleSynced(item.idempotencyKey, r.transaction_id);
      if (r.duplicate) s.alreadySynced++; else s.synced++;
    } catch (e) {
      const ae = toAppError(e);
      if (ae.retryable) { s.stillPending = items.length - i; break; }
      await markSaleRejected(item.idempotencyKey, ae.message);
      s.rejected++;
    }
  }
  return s;
}
