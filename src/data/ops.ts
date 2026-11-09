import { supabase } from '../lib/supabase';
import { toAppError, unwrap } from '../lib/errors';
import type { LocInfo } from '../domain/stockOps';

async function rpc<T>(name: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, params);
  if (error) throw toAppError(error);
  return data as T;
}

export const listLocations = async (): Promise<LocInfo[]> =>
  unwrap(await supabase.from('storage_locations').select('id, name, kind, saleable').eq('active', true).order('name')) as LocInfo[];

export interface TransferItemInput { batch_id: string; from_location_id: string; to_location_id: string; quantity: number; approved_use_by?: string; approved_source?: string }
export const transferStock = (shopId: string, key: string, reason: string, notes: string, items: TransferItemInput[]) =>
  rpc<{ duplicate: boolean; transfer_id: string }>('transfer_stock', {
    p_shop_id: shopId, p_idempotency_key: key, p_transferred_at: null, p_reason: reason, p_notes: notes || null, p_items: items
  });

export const verifyBatchHandling = (batchId: string, approvedUseBy: string | null, source: string, note: string) =>
  rpc<null>('verify_batch_handling', { p_batch_id: batchId, p_approved_use_by: approvedUseBy, p_source: source, p_note: note || null });

export const recordCustomerReturn = (shopId: string, key: string, batchId: string, quantity: number, returnDate: string, reason: string, condition: string, action: string) =>
  rpc<{ duplicate: boolean; return_id: string }>('record_customer_return', {
    p_shop_id: shopId, p_idempotency_key: key, p_batch_id: batchId, p_quantity: quantity, p_return_date: returnDate,
    p_reason: reason, p_condition: condition || null, p_action_taken: action || null
  });

export const resolveCustomerReturn = (returnId: string, outcome: 'release' | 'dispose', toLocationId: string | null, note: string, approvedUseBy: string | null, approvedSource: string | null) =>
  rpc<unknown>('resolve_customer_return', {
    p_return_id: returnId, p_outcome: outcome, p_to_location_id: toLocationId, p_note: note,
    p_approved_use_by: approvedUseBy, p_approved_source: approvedSource
  });

export const recordSupplierReturn = (shopId: string, key: string, batchId: string, locationId: string, quantity: number, returnDate: string, reason: string, reference: string) =>
  rpc<{ duplicate: boolean; return_id: string }>('record_supplier_return', {
    p_shop_id: shopId, p_idempotency_key: key, p_batch_id: batchId, p_location_id: locationId, p_quantity: quantity,
    p_return_date: returnDate, p_reason: reason, p_reference: reference || null
  });

export const completeSupplierReturn = (returnId: string, note: string) =>
  rpc<null>('complete_supplier_return', { p_return_id: returnId, p_note: note || null });

export const processExpiry = (shopId: string, key: string, batchId: string, locationId: string, quantity: number, reason: string, decision: 'dispose' | 'return_to_supplier', notes: string) =>
  rpc<{ duplicate: boolean; processing_id: string }>('process_expiry', {
    p_shop_id: shopId, p_idempotency_key: key, p_batch_id: batchId, p_location_id: locationId, p_quantity: quantity,
    p_reason: reason, p_decision: decision, p_notes: notes || null
  });

export const adjustStock = (shopId: string, key: string, batchId: string, locationId: string, reason: string, change: number | null, newQuantity: number | null, note: string) =>
  rpc<{ duplicate: boolean; previous_quantity?: number; new_quantity?: number }>('adjust_stock', {
    p_shop_id: shopId, p_idempotency_key: key, p_batch_id: batchId, p_location_id: locationId, p_reason_code: reason,
    p_change: change, p_new_quantity: newQuantity, p_note: note || null
  });

// ---- listings -------------------------------------------------------------------------------------
export interface ReturnRow {
  id: string; kind: 'customer' | 'supplier'; batch_id: string; product_id: string; quantity: number; return_date: string;
  reason: string; condition: string | null; action_taken: string | null; reference: string | null;
  status: 'quarantined' | 'released' | 'disposed' | 'processing' | 'completed'; resolution_note: string | null; created_at: string;
}
export const listReturns = async (): Promise<ReturnRow[]> =>
  unwrap(await supabase.from('stock_returns').select('*').order('created_at', { ascending: false }).limit(60)) as ReturnRow[];

export interface AdjustmentRow { id: string; batch_id: string; location_id: string; reason_code: string; previous_quantity: number; adjustment_quantity: number; new_quantity: number; note: string | null; created_at: string }
export const listAdjustments = async (): Promise<AdjustmentRow[]> =>
  unwrap(await supabase.from('inventory_adjustments').select('*').order('created_at', { ascending: false }).limit(40)) as AdjustmentRow[];

export interface ExpiryProcessingRow { id: string; batch_id: string; quantity: number; printed_expiry_date: string; reason: string; decision: string; processed_at: string }
export const listExpiryProcessing = async (): Promise<ExpiryProcessingRow[]> =>
  unwrap(await supabase.from('expiry_processing').select('id, batch_id, quantity, printed_expiry_date, reason, decision, processed_at').order('processed_at', { ascending: false }).limit(40)) as ExpiryProcessingRow[];

export interface StorageHistoryRow {
  id: string; batch_id: string; event: string; quantity: number; thawed: boolean; requires_verification: boolean;
  approved_use_by: string | null; approved_source: string | null; original_printed_expiry: string; note: string | null; occurred_at: string;
}
export const listStorageHistory = async (): Promise<StorageHistoryRow[]> =>
  unwrap(await supabase.from('batch_storage_history')
    .select('id, batch_id, event, quantity, thawed, requires_verification, approved_use_by, approved_source, original_printed_expiry, note, occurred_at')
    .neq('event', 'received').order('occurred_at', { ascending: false }).limit(25)) as StorageHistoryRow[];

// ---- movement history -----------------------------------------------------------------------------
export interface MovementHistoryRow {
  seq: number; movement_id: string; created_at: string; product_id: string; product_code: string; product_name: string;
  batch_id: string; supplier_batch_number: string | null; supplier_id: string; supplier_name: string; location_name: string;
  movement_type: string; quantity_change: number; previous_quantity: number; resulting_quantity: number;
  reference: string | null; reason: string | null; created_by_name: string | null;
}
export interface MovementFilters { productId: string; supplierId: string; batch: string; type: string; user: string }
export async function fetchMovements(f: MovementFilters, limit = 1000): Promise<MovementHistoryRow[]> {
  let q = supabase.from('stock_movement_history').select('*').order('seq', { ascending: false }).limit(limit);
  if (f.productId) q = q.eq('product_id', f.productId);
  if (f.supplierId) q = q.eq('supplier_id', f.supplierId);
  if (f.type) q = q.eq('movement_type', f.type);
  if (f.batch.trim()) q = q.ilike('supplier_batch_number', `%${f.batch.trim()}%`);
  if (f.user.trim()) q = q.ilike('created_by_name', `%${f.user.trim()}%`);
  return unwrap(await q) as MovementHistoryRow[];
}

// ---- team -------------------------------------------------------------------------------------------
export interface TeamMember { user_id: string; email: string; display_name: string | null; role: 'owner' | 'admin' | 'inventory_operator' | 'sales_operator'; created_at: string }
export const listTeam = (shopId: string) => rpc<TeamMember[]>('list_shop_members', { p_shop_id: shopId });
export const addTeamMember = (shopId: string, email: string, role: string, name: string) =>
  rpc<string>('add_shop_member', { p_shop_id: shopId, p_email: email, p_role: role, p_display_name: name || null });
export const removeTeamMember = (shopId: string, userId: string) => rpc<null>('remove_shop_member', { p_shop_id: shopId, p_user_id: userId });
