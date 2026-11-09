import { Link } from 'react-router-dom';
import { useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { loadDashboard } from '../data/dashboard';
import { CATEGORY_LABEL, RISK_LABEL } from '../domain/expiry';
import { MOVEMENT_LABEL } from '../domain/history';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';

export function DashboardPage() {
  const shopId = useShopId();
  const q = useQuery(() => loadDashboard(shopId), [shopId]);
  const online = useOnline();
  const d = q.data;
  return <>
    <PageHeader title="Dashboard" actions={<button onClick={q.reload}>Refresh</button>} />
    <State loading={q.loading} error={q.error ? (online ? q.error : `${q.error} (offline: figures cannot be loaded)`) : null} empty={false} emptyText="" onRetry={q.reload} />
    {d && <>
      {d.pendingSync > 0 && <div className="banner warn-banner" role="status">{d.pendingSync} item(s) pending synchronization on this device. <Link to="/sales">Review</Link></div>}
      <div className="stats">
        <div className="card wide"><span className="muted">Sellable packets</span><strong>{d.sellablePackets.toLocaleString()}</strong>
          <small className="muted">in date, released, in saleable storage</small></div>
        <div className="card"><span className="muted">Quarantined</span><strong>{d.quarantinedPackets}</strong><small className="muted">packets, not for sale</small></div>
        <div className="card"><span className="muted">Today's sales</span><strong>{d.salesToday.packets}</strong><small className="muted">packets · {d.salesToday.transactions} sale(s)</small></div>
        <div className="card"><span className="muted">Expired – review</span><strong className={d.expiredBatches ? 'error' : ''}>{d.expiredBatches}</strong><small className="muted">batches · {d.expiredPackets} packets</small></div>
        <div className="card"><span className="muted">Approaching expiry</span><strong>{d.approachingBatches}</strong><small className="muted">batches</small></div>
        <div className="card"><span className="muted">Estimated at risk</span><strong>{d.packetsAtRisk}</strong><small className="muted">packets (estimate)</small></div>
        <div className="card"><span className="muted">Products</span><strong>{d.productCount}</strong><small className="muted">{d.activeSuppliers} active suppliers</small></div>
        {d.needsVerification > 0 && <div className="card"><span className="muted">Needs verification</span><strong className="error">{d.needsVerification}</strong><small className="muted">batches blocked from sale</small></div>}
      </div>
      {d.productCount === 0 && <p className="muted">No products yet. <Link to="/products">Register your first product.</Link></p>}

      <h2>Needs attention</h2>
      {d.attention.length === 0 ? <p className="muted">Nothing urgent.</p> : (
        <ul className="list">{d.attention.map((a) => (
          <li key={a.batchId} className="card row between">
            <span>{a.productCode} {a.productName}<small className="muted block">Batch {a.batchNumber ?? '—'} · expires {a.printedExpiry} · {a.quantityRemaining} packets</small>
              {a.risk && a.risk.status !== 'already_expired' && <small className="block">{RISK_LABEL[a.risk.status]} ({a.risk.confidence} confidence)</small>}</span>
            <span className={`chip s-${a.category}`}>{CATEGORY_LABEL[a.category]}</span>
          </li>))}</ul>
      )}

      <h2>Recent movements</h2>
      {d.recentMovements.length === 0 ? <p className="muted">No stock movements yet.</p> : (
        <ul className="list">{d.recentMovements.map((m) => (
          <li key={m.movement_id} className="card row between">
            <span>{m.product_name}<small className="muted block">{MOVEMENT_LABEL[m.movement_type as keyof typeof MOVEMENT_LABEL] ?? m.movement_type} · {m.location_name} · {new Date(m.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</small></span>
            <strong className={m.quantity_change > 0 ? 'delta-up' : 'delta-down'}>{m.quantity_change > 0 ? '+' : ''}{m.quantity_change}</strong>
          </li>))}</ul>
      )}
      <p><Link to="/movements">All stock movements →</Link></p>

      <h2>Recent transfers</h2>
      {d.recentTransfers.length === 0 ? <p className="muted">No transfers yet.</p> : (
        <ul className="list">{d.recentTransfers.map((t) => (
          <li key={t.id} className="card">{new Date(t.transferred_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}<small className="muted block">{t.reason}</small></li>))}</ul>
      )}
    </>}
  </>;
}
