import { supabase } from '../lib/supabase';
import { toAppError } from '../lib/errors';
import { listPending, listPendingSales } from '../lib/idb';

export interface AlertCounts {
  expiry: number;            // expired + critical batches that still hold stock
  quarantine: number;        // customer returns awaiting a decision
  verification: number;      // batches blocked until a handling rule is verified
  deliveriesToday: string[]; // active suppliers with a registered schedule delivering today
  lpo: number;               // proposed LPOs pending verification or approval
}

/** Server-side counters for the menu badges. All come from existing tables/views; RLS limits them to this shop. */
export async function loadAlertCounts(): Promise<AlertCounts> {
  const [exp, ver, qua, sch, sup, lpo] = await Promise.all([
    supabase.from('batch_ledger').select('batch_status, days_to_expiry, expiry_critical_days')
      .in('batch_status', ['expired', 'expiring_soon']).gt('quantity_remaining', 0).limit(2000),
    supabase.from('batch_ledger').select('batch_id', { count: 'exact', head: true }).eq('needs_verification', true).gt('quantity_remaining', 0),
    supabase.from('stock_returns').select('id', { count: 'exact', head: true }).eq('status', 'quarantined'),
    supabase.from('supplier_schedules').select('supplier_id, expected_delivery_day_of_week').eq('active', true),
    supabase.from('suppliers').select('id, supplier_name').eq('active', true),
    supabase.from('proposed_lpos').select('id', { count: 'exact', head: true }).in('status', ['pending', 'verified'])
  ]);
  for (const r of [exp, ver, qua, sch, sup]) if (r.error) throw toAppError(r.error);

  const rows = (exp.data ?? []) as { batch_status: string; days_to_expiry: number; expiry_critical_days: number }[];
  const weekday = new Date().getDay();                      // 0 = Sunday, same numbering as supplier_schedules
  const todayIds = new Set(((sch.data ?? []) as { supplier_id: string; expected_delivery_day_of_week: number }[])
    .filter((s) => s.expected_delivery_day_of_week === weekday).map((s) => s.supplier_id));
  return {
    expiry: rows.filter((r) => r.batch_status === 'expired' || r.days_to_expiry <= r.expiry_critical_days).length,
    quarantine: qua.count ?? 0,
    verification: ver.count ?? 0,
    lpo: lpo.error ? 0 : lpo.count ?? 0,          // a missing table (migration not applied yet) must not break the other badges
    deliveriesToday: ((sup.data ?? []) as { id: string; supplier_name: string }[]).filter((s) => todayIds.has(s.id)).map((s) => s.supplier_name)
  };
}

/** What is waiting on THIS device (not yet confirmed by the database). */
export async function loadPendingCounts(): Promise<{ receipts: number; sales: number }> {
  const [r, s] = await Promise.all([listPending().catch(() => []), listPendingSales().catch(() => [])]);
  return { receipts: r.length, sales: s.filter((x) => x.status !== 'synced').length };
}
