import { supabase } from '../lib/supabase';
import { toAppError } from '../lib/errors';
import { fetchLedger } from './ledger';
import type { LedgerRow } from '../domain/ledger';
import type { DailySale, Thresholds } from '../domain/expiry';

export interface ExpiryData {
  ledger: LedgerRow[]; sales: Record<string, DailySale[]>; thresholds: Thresholds; today: string; timezone: string;
}

export async function loadExpiryData(shopId: string): Promise<ExpiryData> {
  const [ledger, shop] = await Promise.all([
    fetchLedger(),
    supabase.from('shops').select('expiry_critical_days, expiry_high_days, expiry_warning_days, timezone').eq('id', shopId).single()
  ]);
  if (shop.error) throw toAppError(shop.error);
  const tz = (shop.data as { timezone: string }).timezone;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const since = new Date(Date.now() - 28 * 86_400_000).toISOString().slice(0, 10);
  const s = await supabase.from('product_daily_sales').select('product_id, sale_date, packets').gte('sale_date', since);
  if (s.error) throw toAppError(s.error);
  const sales: Record<string, DailySale[]> = {};
  for (const r of (s.data ?? []) as { product_id: string; sale_date: string; packets: number }[]) {
    (sales[r.product_id] ??= []).push({ date: r.sale_date, packets: r.packets });
  }
  const t = shop.data as { expiry_critical_days: number; expiry_high_days: number; expiry_warning_days: number };
  return { ledger, sales, today, timezone: tz, thresholds: { critical: t.expiry_critical_days, high: t.expiry_high_days, moderate: t.expiry_warning_days } };
}

export async function saveThresholds(shopId: string, t: Thresholds) {
  const { error } = await supabase.from('shops').update({
    expiry_critical_days: t.critical, expiry_high_days: t.high, expiry_warning_days: t.moderate
  }).eq('id', shopId);
  if (error) throw toAppError(error);
}
