import { supabase } from '../lib/supabase';
import { toAppError, unwrap } from '../lib/errors';
import type { LpoStatus } from '../domain/lpo';

export interface LpoSummary {
  id: string; lpo_number: string; status: LpoStatus; supplier_id: string; supplier_name: string; proposed_order_date: string;
  expected_delivery_date: string | null; current_revision: number; other_charges: number; source: 'manual' | 'planner'; created_at: string; updated_at: string;
  line_count: number; packets: number; subtotal: number; grand_total: number; unpriced_lines: number;
}
export interface LpoHeader {
  id: string; lpo_number: string; status: LpoStatus; supplier_id: string; current_revision: number; proposed_order_date: string; expected_delivery_date: string | null;
  justification: string | null; other_charges: number; other_charges_note: string | null; notes: string | null; source: 'manual' | 'planner'; prepared_by: string | null; created_at: string;
}
export interface LpoItem { id: string; line_no: number; product_id: string; quantity: number; unit_price: number | null; justification: string | null; revision: number }
export interface LpoHistory { id: string; revision: number; from_status: string | null; to_status: string; note: string | null; created_by: string | null; created_at: string }
export interface OfficialLpo {
  id: string; proposed_lpo_id: string; proposed_revision: number; supplier_id: string; official_lpo_number: string; official_lpo_date: string;
  total_amount: number; computed_total: number; document_reference: string | null; notes: string | null; status: 'registered' | 'cancelled'; created_at: string;
}
export interface OfficialItem { id: string; line_no: number; product_id: string; quantity: number; unit_price: number }
export interface LpoDetail { header: LpoHeader; items: LpoItem[]; history: LpoHistory[]; official: OfficialLpo | null; officialItems: OfficialItem[] }

const num = <T extends object>(row: T, keys: string[]): T => {
  const r = { ...row } as Record<string, unknown>;
  for (const k of keys) if (r[k] !== null && r[k] !== undefined) r[k] = Number(r[k]);
  return r as unknown as T;
};

export const listLpos = async (): Promise<LpoSummary[]> =>
  (unwrap(await supabase.from('proposed_lpo_summary').select('*').order('created_at', { ascending: false }).limit(300)) as LpoSummary[])
    .map((r) => num(r, ['other_charges', 'subtotal', 'grand_total']));

export async function getLpo(id: string): Promise<LpoDetail> {
  const [h, items, hist, off] = await Promise.all([
    supabase.from('proposed_lpos').select('*').eq('id', id).maybeSingle(),
    supabase.from('proposed_lpo_items').select('*').eq('lpo_id', id).order('line_no'),
    supabase.from('lpo_status_history').select('*').eq('lpo_id', id).order('created_at'),
    supabase.from('official_lpos').select('*').eq('proposed_lpo_id', id).maybeSingle()
  ]);
  if (h.error) throw toAppError(h.error);
  if (!h.data) throw new Error('Proposed LPO not found.');
  const header = num(h.data as LpoHeader, ['other_charges']);
  const all = (unwrap(items) as LpoItem[]).map((i) => num(i, ['unit_price']));
  const official = off.error ? null : ((off.data as OfficialLpo | null) ? num(off.data as OfficialLpo, ['total_amount', 'computed_total']) : null);
  const officialItems = official
    ? (unwrap(await supabase.from('official_lpo_items').select('*').eq('official_lpo_id', official.id).order('line_no')) as OfficialItem[]).map((i) => num(i, ['unit_price']))
    : [];
  return { header, items: all.filter((i) => i.revision === header.current_revision), history: unwrap(hist) as LpoHistory[], official, officialItems };
}

export const listOfficialLpos = async (): Promise<OfficialLpo[]> =>
  (unwrap(await supabase.from('official_lpos').select('*').order('created_at', { ascending: false }).limit(300)) as OfficialLpo[]).map((r) => num(r, ['total_amount', 'computed_total']));

export interface SupplierLink { supplier_id: string; product_id: string; purchase_cost: number | null; active: boolean }
export const listSupplierLinks = async (): Promise<SupplierLink[]> =>
  (unwrap(await supabase.from('supplier_products').select('supplier_id, product_id, purchase_cost, active')) as SupplierLink[]).map((r) => num(r, ['purchase_cost']));

export interface ShopContact { name: string; address: string | null; phone: string | null; email: string | null }
export const getShopContact = async (shopId: string): Promise<ShopContact> =>
  unwrap(await supabase.from('shops').select('name, address, phone, email').eq('id', shopId).single()) as ShopContact;

export interface LpoLineInput { product_id: string; quantity: number; unit_price: number | null; justification?: string | null }
export interface LpoFields { supplierId: string; orderDate: string; expectedDelivery: string | null; justification: string; notes: string; otherCharges: number; chargesNote: string }

async function rpc<T>(name: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, params);
  if (error) throw toAppError(error);
  return data as T;
}
export const createLpo = (shopId: string, key: string, f: LpoFields, source: 'manual' | 'planner', items: LpoLineInput[]) =>
  rpc<{ duplicate: boolean; id: string; lpo_number: string }>('create_proposed_lpo', {
    p_shop_id: shopId, p_idempotency_key: key, p_supplier_id: f.supplierId, p_order_date: f.orderDate, p_expected_delivery: f.expectedDelivery,
    p_justification: f.justification, p_notes: f.notes, p_other_charges: f.otherCharges, p_source: source, p_items: items
  });
export const saveLpoDraft = (id: string, f: LpoFields, items: LpoLineInput[]) =>
  rpc<null>('save_proposed_lpo_draft', {
    p_id: id, p_supplier_id: f.supplierId, p_order_date: f.orderDate, p_expected_delivery: f.expectedDelivery, p_justification: f.justification,
    p_notes: f.notes, p_other_charges: f.otherCharges, p_other_charges_note: f.chargesNote, p_items: items
  });
export const transitionLpo = (id: string, to: LpoStatus, note: string) => rpc<null>('transition_proposed_lpo', { p_id: id, p_to: to, p_note: note });
export const amendLpo = (id: string, reason: string, f: LpoFields, items: LpoLineInput[]) =>
  rpc<number>('amend_proposed_lpo', { p_id: id, p_reason: reason, p_expected_delivery: f.expectedDelivery, p_other_charges: f.otherCharges, p_notes: f.notes, p_items: items });
export const registerOfficial = (id: string, number: string, date: string, total: number, reference: string, notes: string, items: { product_id: string; quantity: number; unit_price: number }[]) =>
  rpc<{ official_id: string; computed_total: number; total_mismatch: boolean }>('register_official_lpo', {
    p_id: id, p_number: number, p_date: date, p_total: total, p_document_reference: reference, p_notes: notes, p_items: items
  });
