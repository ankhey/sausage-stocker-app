import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { createLpo } from '../data/lpo';
import { loadPlanner } from '../data/planner';
import { lposFromPlans, PlannedLpo } from '../domain/lpo';
import { uid } from '../domain/receipt';
import { toAppError } from '../lib/errors';
import { OptionResult, ProductPlan } from '../domain/purchasing';
import { useQuery } from '../hooks/useQuery';

const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const r1 = (n: number) => (Math.round(n * 10) / 10).toString();
const STATUS: Record<ProductPlan['status'], string> = { order: 'Order', no_order: 'No order needed', no_forecast: 'No forecast', no_supplier: 'Cannot plan', confirm_needed: 'Confirm route first' };
const CHIP: Record<ProductPlan['status'], string> = { order: 's-high', no_order: 's-in_date', no_forecast: 's-unknown', no_supplier: 's-unknown', confirm_needed: 's-on_hold' };

function When({ r }: { r: OptionResult }) {
  return <>Order on <strong>{r.orderDate}</strong>{r.cutoff ? ` before ${r.cutoff}` : ''}{r.cutoffUnknown && <span className="warn-text"> (cutoff time not recorded: confirm with the supplier)</span>} · delivery <strong>{r.deliveryDate}</strong>{r.needsDeliveryConfirmation && <span className="warn-text"> (delivery date uncertain: confirm with the supplier)</span>}</>;
}

function Compare({ plan }: { plan: ProductPlan }) {
  const rows = [...plan.ranked, ...plan.excluded];
  return (
    <div className="table-wrap"><table className="stack-mobile">
      <thead><tr><th>Supplier</th><th>Packets</th><th>Delivery</th><th>Unit cost</th><th>Price premium</th><th>Expiry loss</th><th>Lost sales</th><th>Delay risk</th><th>Cost score</th></tr></thead>
      <tbody>{rows.map((o, i) => (
        <tr key={o.supplierId + o.orderDate} className={i === 0 && !o.excluded ? '' : o.excluded ? 'inactive' : ''}>
          <td className="primary" data-label="Supplier"><strong>{o.supplierName}</strong>{i === 0 && !o.excluded && <small className="block warn-text">recommended</small>}{o.excluded && <small className="block muted">occasional route: not confirmed, not ranked</small>}</td>
          <td data-label="Packets">{o.quantity}{o.limitedBy !== 'none' && <small className="muted block">{o.limitedBy === 'moq' ? 'minimum order' : o.limitedBy === 'pack' ? 'pack size' : o.limitedBy === 'expiry' ? 'limited by expiry' : 'vetoed by expiry'}</small>}</td>
          <td data-label="Delivery">{o.deliveryDate}</td>
          <td data-label="Unit cost">{o.unitCost === null ? <span className="muted">unknown</span> : money(o.unitCost)}</td>
          <td className="hide-sm" data-label="Premium">{o.components ? money(o.components.premium) : '—'}</td>
          <td className="hide-sm" data-label="Expiry loss">{o.components ? money(o.components.expiryLoss) : '—'}</td>
          <td className="hide-sm" data-label="Lost sales">{o.components ? money(o.components.lostSales) : '—'}</td>
          <td className="hide-sm" data-label="Delay risk">{o.components ? money(o.components.delayRisk) : '—'}</td>
          <td data-label="Score">{o.score === null ? '—' : <strong>{money(o.score)}</strong>}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

function PlanCard({ plan }: { plan: ProductPlan }) {
  const r = plan.recommended;
  return (
    <div className="card stack">
      <div className="row between"><strong>{plan.productName}</strong><span className={`chip ${CHIP[plan.status]}`}>{STATUS[plan.status]}</span></div>
      {r && r.quantity > 0 && <>
        <p><strong>{r.quantity} packets</strong> from <strong>{r.supplierName}</strong>{r.orderValue !== null ? ` · value ${money(r.orderValue)}` : ' · cost not recorded'}</p>
        <p className="muted"><When r={r} /></p>
        <p className="muted">
          Expected unmet before delivery: {r1(r.unmetBeforeDelivery)} · after receipt: {r1(r.unmetAfterReceipt)} (high demand: {r1(r.unmetAfterReceiptHigh)}) ·
          expected unsold at expiry: {r1(r.expiryLossPackets)}{r.expiryLossValue !== null ? ` (${money(r.expiryLossValue)})` : ''}
        </p>
      </>}
      {r && r.quantity === 0 && <p className="muted">Next window: <When r={r} /></p>}
      <small className="muted">Forecast confidence: {plan.confidence}</small>
      <details><summary>Why this recommendation</summary>
        <ul>{plan.reasons.map((x) => <li key={x}><small>{x}</small></li>)}</ul>
        {plan.assumptions.length > 0 && <><strong><small>Assumptions and gaps</small></strong><ul>{plan.assumptions.map((x) => <li key={x}><small>{x}</small></li>)}</ul></>}
      </details>
      {(plan.ranked.length + plan.excluded.length) > 1 && <details><summary>Compare suppliers</summary><Compare plan={plan} /></details>}
    </div>
  );
}

export function OrderPlannerPage() {
  const shopId = useShopId();
  const q = useQuery(() => loadPlanner(shopId), [shopId]);
  const [supplier, setSupplier] = useState('');
  const [creating, setCreating] = useState<string | null>(null);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const navigate = useNavigate();
  const d = q.data;

  const view = useMemo(() => {
    if (!d) return null;
    const keep = (p: ProductPlan) => !supplier || p.recommended?.supplierId === supplier || p.ranked.some((r) => r.supplierId === supplier);
    const plans = d.plans.filter(keep);
    const orders = plans.filter((p) => p.status === 'order');
    const bySupplier = new Map<string, { name: string; products: number; packets: number; value: number; priced: number }>();
    for (const p of orders) {
      const r = p.recommended as OptionResult;
      const e = bySupplier.get(r.supplierId) ?? { name: r.supplierName, products: 0, packets: 0, value: 0, priced: 0 };
      e.products++; e.packets += r.quantity; if (r.orderValue !== null) { e.value += r.orderValue; e.priced++; }
      bySupplier.set(r.supplierId, e);
    }
    return {
      today: orders.filter((p) => p.urgency === 'today'), soon: orders.filter((p) => p.urgency === 'soon'), later: orders.filter((p) => p.urgency === 'later'),
      none: plans.filter((p) => p.status === 'no_order'), attention: plans.filter((p) => ['no_forecast', 'no_supplier', 'confirm_needed'].includes(p.status)),
      orders, bySupplier: [...bySupplier.values()], lpos: lposFromPlans(plans.filter((p) => !supplier || p.recommended?.supplierId === supplier)),
      value: orders.reduce((a, p) => a + (p.recommended?.orderValue ?? 0), 0),
      loss: orders.reduce((a, p) => a + (p.recommended?.expiryLossValue ?? 0), 0),
      unmet: orders.reduce((a, p) => a + (p.recommended ? p.recommended.unmetBeforeDelivery + p.recommended.unmetAfterReceipt : 0), 0)
    };
  }, [d, supplier]);

  async function createFrom(g: PlannedLpo) {
    setCreating(g.supplierId); setCreateErr(null);
    try {
      const r = await createLpo(shopId, uid(), { supplierId: g.supplierId, orderDate: g.orderDate, expectedDelivery: g.expectedDelivery, justification: 'Created from the Order Planner recommendations.', notes: '', otherCharges: 0, chargesNote: '' },
        'planner', g.lines.map((l) => ({ product_id: l.productId, quantity: l.quantity, unit_price: l.unitPrice, justification: l.justification })));
      navigate(`/lpos/${r.id}`);
    } catch (e) { setCreateErr(`Not created: ${toAppError(e).message}`); } finally { setCreating(null); }
  }

  const Section = ({ title, plans, note }: { title: string; plans: ProductPlan[]; note?: string }) => plans.length === 0 ? null : <>
    <h2>{title} ({plans.length})</h2>{note && <p className="muted">{note}</p>}{plans.map((p) => <PlanCard key={p.productId} plan={p} />)}</>;

  return <>
    <PageHeader title="Order Planner" actions={<button onClick={q.reload}>Refresh</button>} />
    <div className="banner">Decision support only. These are recommendations from your recorded stock, batches, forecast and supplier schedules. Nothing is ordered or sent to a supplier, and you decide what to buy.</div>
    <State loading={q.loading} error={q.error} empty={false} emptyText="" onRetry={q.reload} />
    {d && view && <>
      <div className="banner"><strong>Now:</strong> {d.now.date} {d.now.time} (shop time). Forecast confidence is capped at <strong>{d.forecast.cap === 'none' ? 'no forecast' : d.forecast.cap}</strong>. See <Link to="/analytics/readiness">Data Readiness</Link>.</div>
      <div className="stats">
        <div className="card wide"><span className="muted">Order today</span><strong>{view.today.length}</strong><small className="muted">product(s) whose best order window is today</small></div>
        <div className="card"><span className="muted">Recommended orders</span><strong>{money(view.value)}</strong><small className="muted">value at recorded costs · {view.orders.length} product(s)</small></div>
        <div className="card"><span className="muted">Expected expiry loss</span><strong>{money(view.loss)}</strong><small className="muted">on the recommended orders</small></div>
        <div className="card"><span className="muted">Expected unmet demand</span><strong>{r1(view.unmet)}</strong><small className="muted">packets, even with these orders</small></div>
      </div>
      <select aria-label="Supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)}><option value="">All suppliers</option>{d.suppliers.map((s) => <option key={s.supplier.id} value={s.supplier.id}>{s.supplier.supplier_name}</option>)}</select>

      {view.bySupplier.length > 0 && <><h2>By supplier</h2><ul className="list">{view.bySupplier.map((s) => <li key={s.name} className="card row between"><span>{s.name}<small className="muted block">{s.products} product(s) · {s.packets} packets</small></span><strong>{s.priced === s.products ? money(s.value) : `${money(s.value)}+`}</strong></li>)}</ul></>}

      {view.lpos.length > 0 && <>
        <h2>Prepare proposed LPOs</h2>
        <p className="muted">Creates an internal draft you can edit, verify and approve. It does not order anything.</p>
        {createErr && <div className="banner error-banner" role="alert">{createErr}</div>}
        {view.lpos.map((g) => <div key={g.supplierId} className="card row between"><span>{g.supplierName}<small className="muted block">{g.lines.length} product(s) · {g.lines.reduce((a, l) => a + l.quantity, 0)} packets · order {g.orderDate}</small></span><button className="primary" onClick={() => void createFrom(g)} disabled={creating !== null}>{creating === g.supplierId ? 'Creating…' : 'Create proposed LPO'}</button></div>)}
      </>}

      <Section title="Order today" plans={view.today} note="Check the order cutoff with the supplier; times marked unknown have not been recorded." />
      <Section title="Order soon" plans={view.soon} />
      <Section title="Later windows" plans={view.later} />
      <Section title="Needs attention" plans={view.attention} />
      <Section title="No order needed now" plans={view.none} />
      {d.plans.length === 0 && <p className="muted">No active products yet.</p>}
      <p className="muted">Quantities come from a day-by-day simulation: FEFO sales against the batches really on hand, forecast demand until the supplier's next delivery, a safety buffer, minimum order and pack size, and a limit so the new batch is not expected to expire unsold. Packets expected to expire before they are needed are not counted as stock.</p>
    </>}
  </>;
}
