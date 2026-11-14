import { supabase } from '../lib/supabase';
import { toAppError, unwrap } from '../lib/errors';
import type { Supplier, SupplierOrder, SupplierProduct, SupplierSchedule } from '../types/db';

export const listSuppliers = async (): Promise<Supplier[]> =>
  unwrap(await supabase.from('suppliers').select('*').order('supplier_name'));

export async function saveSupplier(shopId: string, id: string | null, v: Record<string, unknown>) {
  const res = id
    ? await supabase.from('suppliers').update(v).eq('id', id)
    : await supabase.from('suppliers').insert({ ...v, shop_id: shopId });
  if (res.error) throw toAppError(res.error);
}

export const listSchedules = async (supplierId: string): Promise<SupplierSchedule[]> =>
  unwrap(await supabase.from('supplier_schedules').select('*').eq('supplier_id', supplierId)
    .order('order_day_of_week'));

export async function saveSchedule(shopId: string, supplierId: string, id: string | null, v: Record<string, unknown>) {
  const res = id
    ? await supabase.from('supplier_schedules').update(v).eq('id', id)
    : await supabase.from('supplier_schedules').insert({ ...v, shop_id: shopId, supplier_id: supplierId });
  if (res.error) throw toAppError(res.error);
}

export const listSupplierOrders = async (supplierId: string): Promise<SupplierOrder[]> =>
  unwrap(await supabase.from('supplier_orders').select('*').eq('supplier_id', supplierId)
    .order('order_date', { ascending: false }).limit(50));

export async function saveSupplierOrder(shopId: string, supplierId: string, id: string | null, v: Record<string, unknown>) {
  const res = id
    ? await supabase.from('supplier_orders').update(v).eq('id', id)
    : await supabase.from('supplier_orders').insert({ ...v, shop_id: shopId, supplier_id: supplierId });
  if (res.error) throw toAppError(res.error);
}

export const listLinksForSupplier = async (supplierId: string) =>
  unwrap(await supabase.from('supplier_products')
    .select('*, products(internal_code, product_name)').eq('supplier_id', supplierId)) as
    (SupplierProduct & { products: { internal_code: string; product_name: string } | null })[];

export async function updateSupplierProduct(id: string, v: Record<string, unknown>) {
  const res = await supabase.from('supplier_products').update(v).eq('id', id);
  if (res.error) throw toAppError(res.error);
}

export interface ExceptionRow {
  id: string; supplier_id: string; schedule_id: string | null; exception_date: string;
  kind: 'unavailable' | 'extra' | 'cutoff_override' | 'confirmed'; delivery_date: string | null; cutoff_time: string | null; note: string | null;
}
export const listExceptions = async (supplierId: string): Promise<ExceptionRow[]> =>
  unwrap(await supabase.from('supplier_schedule_exceptions').select('*').eq('supplier_id', supplierId).order('exception_date', { ascending: false }).limit(60));
export async function saveException(shopId: string, supplierId: string, v: Record<string, unknown>) {
  const res = await supabase.from('supplier_schedule_exceptions').insert({ ...v, shop_id: shopId, supplier_id: supplierId });
  if (res.error) throw toAppError(res.error);
}
export async function deleteException(id: string) {
  const res = await supabase.from('supplier_schedule_exceptions').delete().eq('id', id);
  if (res.error) throw toAppError(res.error);
}
