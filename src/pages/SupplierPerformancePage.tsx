import { Link } from 'react-router-dom';
import { useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { loadSupplierPerformance } from '../data/planner';
import { DAY_NAMES } from '../domain/schedule';
import { useQuery } from '../hooks/useQuery';

const CONF = { low: 's-expiring_soon', medium: 's-moderate', high: 's-in_date' } as const;
const pct = (n: number | null) => (n === null ? '—' : `${Math.round(n * 100)}%`);

export function SupplierPerformancePage() {
  const shopId = useShopId();
  const q = useQuery(() => loadSupplierPerformance(shopId), [shopId]);
  return <>
    <PageHeader title="Supplier Performance" actions={<button onClick={q.reload}>Refresh</button>} />
    <State loading={q.loading} error={q.error} empty={false} emptyText="" onRetry={q.reload} />
    {q.data && <>
      <p className="muted">Everything here comes from your own records: the orders and arrival dates you log on <Link to="/schedules">Supplier Schedules</Link> and the batches you receive. Nothing is taken from a supplier's claims.</p>
      {q.data.suppliers.length === 0 && <p className="muted">No active suppliers.</p>}
      {q.data.suppliers.map(({ supplier, rules, opportunities, performance: p, leadTime: lt, scheduled }) => (
        <div className="card stack" key={supplier.id}>
          <div className="row between"><strong>{supplier.supplier_name}</strong><span className={`chip ${CONF[lt.confidence]}`}>lead time: {lt.confidence} confidence</span></div>
          <div>
            <strong><small>Schedule</small></strong>
            {scheduled ? <ul>{rules.filter((r) => r.active).map((r) => <li key={r.id}><small>Order {DAY_NAMES[r.orderDow]} → delivery {DAY_NAMES[r.deliveryDow]} ({r.type}; cutoff {r.cutoffTime ? r.cutoffTime.slice(0, 5) : 'not recorded'})</small></li>)}</ul>
              : <p className="muted"><small>No fixed ordering day. Orders depend on stock and demand, so delivery timing is learned from the arrival dates you record.</small></p>}
          </div>
          {opportunities.length > 0 && <div><strong><small>Next order windows</small></strong>
            <ul>{opportunities.slice(0, 4).map((o) => <li key={o.orderDate + o.deliveryDate}><small>{o.label}: {o.orderDate} → {o.deliveryDate}{o.cutoff ? `, cutoff ${o.cutoff}` : ', cutoff not recorded'}{o.needsConfirmation && !o.confirmed ? ' · availability must be confirmed' : ''}</small></li>)}</ul></div>}
          <div className="stats">
            <div className="card"><span className="muted">Average lead time</span><strong>{p.avgLeadDays ?? '—'}</strong><small className="muted">days, {p.samples} delivery(ies)</small></div>
            <div className="card"><span className="muted">Planning window</span><strong>{lt.days ?? '—'}</strong><small className="muted">days (conservative)</small></div>
            <div className="card"><span className="muted">On-time rate</span><strong>{pct(p.onTimeRate)}</strong><small className="muted">{p.promisedSamples} with a promised date{p.delayedCount ? ` · ${p.delayedCount} late` : ''}</small></div>
            <div className="card"><span className="muted">Shelf life on receipt</span><strong>{p.avgShelfLifeOnReceipt ?? '—'}</strong><small className="muted">days, {p.shelfSamples} batch(es)</small></div>
          </div>
          <small className="muted">{lt.note}</small>
          {lt.needsDeliveryConfirmation && <small className="warn-text">Confirm the expected delivery date with this supplier before relying on it.</small>}
        </div>))}
      <div className="banner">Fulfilment rate, short deliveries, rejected items and quality issues need delivery notes (GRNs) tied to orders. That workflow is not built yet, so those measures are not shown rather than estimated.</div>
    </>}
  </>;
}
