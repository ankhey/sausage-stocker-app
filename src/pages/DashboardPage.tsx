import { Link } from 'react-router-dom';
import { useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { loadDashboard } from '../data/dashboard';
import { CATEGORY_LABEL, RISK_LABEL } from '../domain/expiry';
import { MOVEMENT_LABEL } from '../domain/history';
import { useAlerts } from '../hooks/useAlerts';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';

function Stat({ to, label, value, sub, tone, wide }: { to: string; label: string; value: string | number; sub: string; tone?: 'alert'; wide?: boolean }) {
  return (
    <Link to={to} className={`card stat${wide ? ' wide' : ''}`}>
      <span className="muted">{label}</span><strong className={tone === 'alert' && Number(value) > 0 ? 'error' : ''}>{value}</strong><small className="muted">{sub}</small>
    </Link>
  );
}

export function DashboardPage() {
  const shopId = useShopId();
  const q = useQuery(() => loadDashboard(shopId), [shopId]);
  const online = useOnline();
  const { deliveriesToday } = useAlerts();
  const d = q.data;
  return <>
    <PageHeader title="Dashboard" actions={<button onClick={q.reload}>Refresh</button>} />
    <State loading={q.loading} error={q.error ? (online ? q.error : `${q.error} (offline: figures cannot be loaded)`) : null} empty={false} emptyText="" onRetry={q.reload} />
    {d && <>
      {d.pendingSync > 0 && <div className="banner warn-banner" role="status">{d.pendingSync} item(s) pending synchronization on this device. <Link to="/sales">Review</Link></div>}
      <div className="stats">
        <Stat to="/ledger" wide label="Sellable packets" value={d.sellablePackets.toLocaleString()} sub="in date, released, in saleable storage" />
        <Stat to="/returns" label="Quarantined" value={d.quarantinedPackets} sub="packets, not for sale" />
        <Stat to="/sales" label="Today's sales" value={d.salesToday.packets} sub={`packets · ${d.salesToday.transactions} sale(s)`} />
        <Stat to="/expiry" tone="alert" label="Expired – review" value={d.expiredBatches} sub={`batches · ${d.expiredPackets} packets`} />
        <Stat to="/expiry" label="Approaching expiry" value={d.approachingBatches} sub="batches" />
        <Stat to="/expiry" label="Estimated at risk" value={d.packetsAtRisk} sub="packets (estimate)" />
        <Stat to="/products" label="Products" value={d.productCount} sub={`${d.activeSuppliers} active suppliers`} />
        {d.needsVerification > 0 && <Stat to="/transfers" tone="alert" label="Needs verification" value={d.needsVerification} sub="batches blocked from sale" />}
      </div>
      {deliveriesToday.length > 0 && (
        <div className="banner" role="status"><strong>Deliveries expected today:</strong> {deliveriesToday.join(', ')}. <Link to="/receive">Receive stock</Link></div>
      )}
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
