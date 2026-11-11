import { useMemo, useState } from 'react';
import { PageHeader, State } from '../components/ui';
import { BarChart } from '../components/BarChart';
import { loadAnalytics } from '../data/analytics';
import {
  addDays, daysInRange, demandChange, filterFacts, Granularity, groupPackets, productTotals, seriesByBucket, slowMovers, stockoutDays, totals
} from '../domain/analytics';
import { todayIso } from '../domain/receipt';
import { useQuery } from '../hooks/useQuery';

const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const TREND = { rising: 'Rising', declining: 'Declining', steady: 'Steady', insufficient: 'Not enough data' } as const;

export function AnalyticsPage() {
  const [to, setTo] = useState(todayIso());
  const [from, setFrom] = useState(addDays(todayIso(), -27));
  const [g, setG] = useState<Granularity>('day');
  const [productId, setProductId] = useState(''); const [category, setCategory] = useState('');
  const [supplierId, setSupplierId] = useState(''); const [storage, setStorage] = useState('');
  const valid = from <= to && daysInRange(from, to) <= 366;
  const q = useQuery(() => loadAnalytics(from, to), [from, to]);
  const preset = (days: number) => { const t = todayIso(); setTo(t); setFrom(addDays(t, -(days - 1))); };

  const view = useMemo(() => {
    if (!q.data) return null;
    const d = q.data;
    const facts = filterFacts(d.facts, { from, to, productId, category, supplierId, storage });
    const days = daysInRange(from, to);
    const out = stockoutDays(d.net, from, to);
    const names = new Map(d.products.map((p) => [p.id, p.product_name]));
    const prodTotals = productTotals(facts, days);
    const changes = new Map(demandChange(facts, from, to).map((c) => [c.productId, c]));
    const censored = productId ? out.get(productId) : undefined;
    const series = seriesByBucket(facts, g, from, to).map((b) => ({
      label: b.key, value: b.packets, muted: g === 'day' && !!censored?.has(b.key)
    }));
    const stocked = new Set(d.inStockProductIds);
    const slow = slowMovers(d.products.filter((p) => p.active && stocked.has(p.id)), productTotals(d.facts.filter((x) => x.sale_date >= from && x.sale_date <= to), days), to);
    return { facts, days, out, names, prodTotals, changes, series, t: totals(facts, days), slow,
      byCategory: groupPackets(facts, (x) => x.category), bySupplier: groupPackets(facts, (x) => x.supplier_name) };
  }, [q.data, from, to, g, productId, category, supplierId, storage]);

  return <>
    <PageHeader title="Sales Analytics" actions={<button onClick={q.reload}>Refresh</button>} />
    <div className="card stack">
      <div className="row">
        {[7, 28, 90].map((n) => <button key={n} onClick={() => preset(n)}>Last {n} days</button>)}
      </div>
      <div className="pair">
        <label className="field"><span>From</span><input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="field"><span>To</span><input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <div className="grid2">
        <select aria-label="Product" value={productId} onChange={(e) => setProductId(e.target.value)}><option value="">All products</option>{(q.data?.products ?? []).map((p) => <option key={p.id} value={p.id}>{p.internal_code} {p.product_name}</option>)}</select>
        <select aria-label="Category" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Cooked + uncooked</option><option value="cooked">Cooked</option><option value="uncooked">Uncooked</option></select>
        <select aria-label="Supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}><option value="">All suppliers (source of the batch sold)</option>{(q.data?.suppliers ?? []).map((s) => <option key={s.id} value={s.id}>{s.supplier_name}</option>)}</select>
        <select aria-label="Storage" value={storage} onChange={(e) => setStorage(e.target.value)}><option value="">Chilled + frozen</option><option value="chilled">Chilled</option><option value="frozen">Frozen</option></select>
      </div>
      {!valid && <p className="error" role="alert">Choose a start date on or before the end date, within 366 days.</p>}
    </div>

    <State loading={q.loading} error={q.error} empty={false} emptyText="" onRetry={q.reload} />
    {view && valid && <>
      {view.t.packets === 0 && <div className="banner">No completed sales in this period{productId || category || supplierId || storage ? ' for these filters' : ''}. Record sales on the Record Sales page and they appear here.</div>}
      {q.data?.truncated && <div className="banner warn-banner">More than 20,000 sale lines match; narrow the date range for complete figures.</div>}

      <div className="stats">
        <div className="card wide"><span className="muted">Packets sold</span><strong>{view.t.packets.toLocaleString()}</strong><small className="muted">{view.days} day(s) · {view.t.avgPerDay.toFixed(1)} per day · sales on {view.t.daysWithSales} day(s)</small></div>
        <div className="card"><span className="muted">Customer returns</span><strong>{q.data?.returnedPackets ?? 0}</strong><small className="muted">packets, shown separately, not subtracted</small></div>
        <div className="card"><span className="muted">Sales value</span><strong>{money(view.t.salesValue)}</strong><small className="muted">{Math.round(view.t.valueCoverage * 100)}% of lines have a recorded price</small></div>
        <div className="card"><span className="muted">Gross profit (estimate)</span><strong>{view.t.profitCoverage > 0 ? money(view.t.grossProfit) : '—'}</strong><small className="muted">{view.t.profitCoverage > 0 ? `${Math.round(view.t.profitCoverage * 100)}% of lines have price and cost; not net profit` : 'needs price and cost at time of sale'}</small></div>
      </div>

      <div className="card">
        <div className="row between"><h2 style={{ margin: 0 }}>Packets sold</h2>
          <span className="row">{(['day', 'week', 'month'] as Granularity[]).map((x) => <button key={x} className={g === x ? 'primary' : ''} onClick={() => setG(x)}>{x === 'day' ? 'Daily' : x === 'week' ? 'Weekly' : 'Monthly'}</button>)}</span></div>
        <BarChart data={view.series} />
        {productId && g === 'day' && <p className="muted">Dashed bars are days that ended with no stock on hand. Sales on those days may understate real demand.</p>}
      </div>

      <h2>Products</h2>
      <div className="table-wrap">
        {view.prodTotals.length > 0 ? (
          <table className="stack-mobile">
            <thead><tr><th>Product</th><th>Packets</th><th>Per day</th><th>Days sold</th><th>Stock-out days</th><th>Demand change</th></tr></thead>
            <tbody>{view.prodTotals.slice(0, 60).map((p) => {
              const c = view.changes.get(p.productId);
              return (
                <tr key={p.productId}>
                  <td className="primary" data-label="Product"><strong>{view.names.get(p.productId) ?? 'Product'}</strong></td>
                  <td data-label="Packets"><strong>{p.packets}</strong></td>
                  <td data-label="Per day">{p.avgPerDay.toFixed(1)}</td>
                  <td data-label="Days sold">{p.daysWithSales}</td>
                  <td data-label="Stock-out days">{view.out.get(p.productId)?.size ?? 0}</td>
                  <td data-label="Demand change"><span className={`chip ${c?.trend === 'rising' ? 's-in_date' : c?.trend === 'declining' ? 's-expired' : 's-unknown'}`}>{TREND[c?.trend ?? 'insufficient']}</span>
                    {c?.pct != null && c.trend !== 'insufficient' && <small className="muted block">{c.pct > 0 ? '+' : ''}{Math.round(c.pct * 100)}% per day, later half vs earlier half</small>}</td>
                </tr>);
            })}</tbody>
          </table>
        ) : <p className="muted">No product sales in this period.</p>}
      </div>

      <div className="grid2">
        <div className="card"><h3>By category</h3>{view.byCategory.length === 0 ? <p className="muted">—</p> : view.byCategory.map((r) => <p key={r.key} className="row between" style={{ margin: '.3rem 0' }}><span>{r.key}</span><strong>{r.packets}</strong></p>)}</div>
        <div className="card"><h3>By supplier of the batch sold</h3>{view.bySupplier.length === 0 ? <p className="muted">—</p> : view.bySupplier.map((r) => <p key={r.key} className="row between" style={{ margin: '.3rem 0' }}><span>{r.key}</span><strong>{r.packets}</strong></p>)}</div>
      </div>

      <h2>Slow-moving products</h2>
      <p className="muted">Active products with stock on hand that sold fewer than 0.5 packets a day in this period. Products registered in the last 14 days are not judged.</p>
      {view.slow.length === 0 ? <p className="muted">None.</p> : (
        <ul className="list">{view.slow.slice(0, 15).map((s) => <li key={s.productId} className="card row between"><span>{view.names.get(s.productId) ?? 'Product'}</span><span>{s.packets} packets · {s.avgPerDay.toFixed(2)} per day</span></li>)}</ul>
      )}

      <div className="banner">
        <strong>How to read this.</strong> Sales are not always demand: a product that sold nothing while out of stock may still have had customers.
        Stock-out days come from recorded stock movements (expired or held stock still counts as on hand, so some stock-outs are not detected).
        Every figure comes from completed sale records. Cancellations are not recorded in this system, and customer returns are shown separately.
        Sales made before price recording was added have no price and are left out of value and profit.
      </div>
    </>}
  </>;
}
