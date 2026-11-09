import { supabase } from '../lib/supabase';
import { toAppError } from '../lib/errors';
import { loadExpiryData } from './expiry';
import { fetchMovements, MovementHistoryRow } from './ops';
import { buildExpiryRows, ExpiryRow } from '../domain/expiryView';
import { listPending, listPendingSales } from '../lib/idb';

export interface DashboardData {
  productCount: number; activeSuppliers: number;
  sellablePackets: number; quarantinedPackets: number; expiredBatches: number; expiredPackets: number;
  approachingBatches: number; needsVerification: number; packetsAtRisk: number;
  salesToday: { transactions: number; packets: number };
  attention: ExpiryRow[]; recentMovements: MovementHistoryRow[];
  recentTransfers: { id: string; transferred_at: string; reason: string }[];
  pendingSync: number; today: string;
}

/** Every figure comes from database records, except "pending sync", which is what is waiting on THIS device. */
export async function loadDashboard(shopId: string): Promise<DashboardData> {
  const exp = await loadExpiryData(shopId);
  const [p, s, tx, tr, moves, pendingR, pendingS] = await Promise.all([
    supabase.from('products').select('id', { count: 'exact', head: true }),
    supabase.from('suppliers').select('id', { count: 'exact', head: true }).eq('active', true),
    supabase.from('sales_transactions').select('occurred_at').gte('occurred_at', new Date(Date.now() - 36 * 3_600_000).toISOString()),
    supabase.from('stock_transfers').select('id, transferred_at, reason').order('created_at', { ascending: false }).limit(5),
    fetchMovements({ productId: '', supplierId: '', batch: '', type: '', user: '' }, 6),
    listPending().catch(() => []),
    listPendingSales().catch(() => [])
  ]);
  for (const r of [p, s, tx, tr]) if (r.error) throw toAppError(r.error);

  const { rows } = buildExpiryRows(exp.ledger, exp.sales, exp.thresholds, exp.today);
  const live = exp.ledger.filter((r) => r.quantity_remaining > 0 && r.batch_status !== 'discarded');
  const inTz = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: exp.timezone });
  const todayPackets = Object.values(exp.sales).flat().filter((d) => d.date === exp.today).reduce((a, d) => a + d.packets, 0);

  return {
    productCount: p.count ?? 0, activeSuppliers: s.count ?? 0,
    sellablePackets: exp.ledger.filter((r) => r.eligible_for_sale).reduce((a, r) => a + (r.sellable_quantity ?? r.quantity_remaining), 0),
    quarantinedPackets: live.reduce((a, r) => a + (r.quarantined_quantity ?? 0), 0),
    expiredBatches: live.filter((r) => r.batch_status === 'expired').length,
    expiredPackets: live.filter((r) => r.batch_status === 'expired').reduce((a, r) => a + r.quantity_remaining, 0),
    approachingBatches: live.filter((r) => r.batch_status === 'expiring_soon').length,
    needsVerification: live.filter((r) => r.needs_verification).length,
    packetsAtRisk: rows.filter((r) => r.category !== 'expired' && r.risk && (r.risk.status === 'partial_loss_risk' || r.risk.status === 'full_loss_risk'))
      .reduce((a, r) => a + (r.risk?.expectedUnsold ?? 0), 0),
    salesToday: { transactions: ((tx.data ?? []) as { occurred_at: string }[]).filter((t) => inTz(t.occurred_at) === exp.today).length, packets: todayPackets },
    attention: rows.filter((r) => r.category === 'expired' || r.category === 'critical' || r.risk?.status === 'full_loss_risk').slice(0, 6),
    recentMovements: moves,
    recentTransfers: (tr.data ?? []) as DashboardData['recentTransfers'],
    pendingSync: pendingR.length + pendingS.filter((x) => x.status !== 'synced').length,
    today: exp.today
  };
}
