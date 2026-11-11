import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { loadForecastAccuracy, loadForecasts, saveForecastRun } from '../data/forecast';
import { can } from '../domain/permissions';
import { uid } from '../domain/receipt';
import { Range } from '../domain/forecast';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

const METHOD = { none: 'No forecast', baseline: 'Flat average', weighted_ma: 'Weighted average + weekdays', ets_weekday: 'Smoothing + weekdays' } as const;
const CONF = { low: 's-expiring_soon', medium: 's-moderate', high: 's-in_date' } as const;
const TREND = { improving: 'Improving', deteriorating: 'Deteriorating', steady: 'Steady', insufficient: 'Not enough data yet' } as const;
const r1 = (n: number) => (Math.round(n * 10) / 10).toString();

function Cell({ r }: { r: Range | null }) {
  if (!r) return <span className="muted">—</span>;
  return <><strong>{r1(r.expected)}</strong><small className="muted block">{r1(r.low)}–{r1(r.high)}</small></>;
}

export function DemandForecastPage() {
  const shopId = useShopId();
  const { role } = useAuth();
  const online = useOnline();
  const fc = useQuery(() => loadForecasts(shopId), [shopId]);
  const acc = useQuery(loadForecastAccuracy, []);
  const [key, setKey] = useState(uid());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const d = fc.data;
  const names = new Map((d?.products ?? []).map((p) => [p.id, p.product_name]));

  async function save() {
    if (!d) return;
    setBusy(true); setMsg(null); setErr(null);
    try {
      const r = await saveForecastRun(shopId, key, d);
      setMsg(r.duplicate ? 'This forecast run was already saved.' : `Saved ${r.items} daily forecasts. They will be compared with actual sales as each day passes.`);
      setKey(uid()); acc.reload();
    } catch (e) { setErr(`Not saved: ${toAppError(e).message}`); } finally { setBusy(false); }
  }

  return <>
    <PageHeader title="Demand Forecasting" actions={<>
      <button onClick={() => { fc.reload(); acc.reload(); }}>Refresh</button>
      {can(role, 'adjust') && <button className="primary" onClick={save} disabled={busy || !online || !d}>{busy ? 'Saving…' : 'Save forecast run'}</button>}
    </>} />
    <State loading={fc.loading} error={fc.error} empty={false} emptyText="" onRetry={fc.reload} />
    {msg && <div className="banner ok-banner" role="status">{msg}</div>}
    {err && <div className="banner error-banner" role="alert">{err}</div>}
    {d && <>
      <div className="banner"><strong>Confidence is capped at: {d.cap === 'none' ? 'no forecast' : d.cap}.</strong> {d.capSummary} See <Link to="/analytics/readiness">Data Readiness</Link>.</div>
      <div className="table-wrap">
        {d.forecasts.length === 0 ? <p className="muted">No active products.</p> : (
          <table className="stack-mobile">
            <thead><tr><th>Product</th><th>Method</th><th>Confidence</th><th>Tomorrow</th><th>Next 3 days</th><th>Next 7 days</th><th>Next 14 days</th><th>Next 28 days</th><th>Data used</th></tr></thead>
            <tbody>{d.forecasts.map((f) => (
              <tr key={f.productId}>
                <td className="primary" data-label="Product"><strong>{names.get(f.productId)}</strong></td>
                <td data-label="Method">{METHOD[f.method]}</td>
                <td data-label="Confidence"><span className={`chip ${CONF[f.confidence]}`}>{f.confidence}</span></td>
                <td data-label="Tomorrow"><Cell r={f.method === 'none' ? null : f.tomorrow} /></td>
                <td className="hide-sm" data-label="3 days"><Cell r={f.method === 'none' ? null : f.next3} /></td>
                <td data-label="7 days"><Cell r={f.method === 'none' ? null : f.next7} /></td>
                <td className="hide-sm" data-label="14 days"><Cell r={f.method === 'none' ? null : f.next14} /></td>
                <td className="hide-sm" data-label="28 days"><Cell r={f.next28} /></td>
                <td data-label="Data used"><small>{f.observedDays} day(s){f.censoredDays > 0 ? ` · ${f.censoredDays} stock-out excluded` : ''}</small>
                  <details><summary>Why</summary>{f.notes.map((n) => <small key={n} className="block muted">{n}</small>)}</details></td>
              </tr>))}</tbody>
          </table>
        )}
      </div>
      <p className="muted">Packets expected to sell, with an 80% range beneath. Forecasts come from your recorded sales only, using simple statistical methods (averages, weekday patterns, smoothing). They are estimates, not promises, and a product with little history is labelled low confidence rather than skipped.</p>
    </>}

    <h2>Accuracy of saved forecasts</h2>
    <State loading={acc.loading} error={acc.error} empty={!acc.data?.overall} emptyText="No saved forecast has reached its date yet. Save a forecast run today; accuracy appears as each day passes." onRetry={acc.reload} />
    {acc.data?.overall && <>
      <div className="stats">
        <div className="card"><span className="muted">Mean absolute error</span><strong>{r1(acc.data.overall.mae)}</strong><small className="muted">packets per product-day</small></div>
        <div className="card"><span className="muted">Bias</span><strong>{acc.data.overall.bias > 0 ? '+' : ''}{r1(acc.data.overall.bias)}</strong><small className="muted">{acc.data.overall.bias > 0 ? 'forecasts run high' : acc.data.overall.bias < 0 ? 'forecasts run low' : 'balanced'}</small></div>
        <div className="card"><span className="muted">WAPE</span><strong>{acc.data.overall.wape === null ? '—' : `${Math.round(acc.data.overall.wape * 100)}%`}</strong><small className="muted">{acc.data.overall.avgActual < 1 ? 'low volume: do not rely on this' : 'share of sales missed'}</small></div>
        <div className="card"><span className="muted">Direction</span><strong>{TREND[acc.data.trend]}</strong><small className="muted">{acc.data.days} day(s) measured</small></div>
      </div>
      <div className="table-wrap"><table className="stack-mobile">
        <thead><tr><th>Product</th><th>Days</th><th>MAE</th><th>Bias</th><th>WAPE</th><th>Direction</th></tr></thead>
        <tbody>{acc.data.byProduct.slice(0, 40).map((p) => (
          <tr key={p.productId}><td className="primary" data-label="Product"><strong>{names.get(p.productId) ?? 'Product'}</strong></td>
            <td data-label="Days">{p.summary.n}</td><td data-label="MAE">{r1(p.summary.mae)}</td>
            <td data-label="Bias">{p.summary.bias > 0 ? '+' : ''}{r1(p.summary.bias)}</td>
            <td data-label="WAPE">{p.summary.wape === null || p.summary.avgActual < 1 ? '—' : `${Math.round(p.summary.wape * 100)}%`}</td>
            <td data-label="Direction">{TREND[p.trend]}</td></tr>))}</tbody>
      </table></div>
      <p className="muted">Compares the latest forecast made before each day with what actually sold. Days when stock ran out are not removed here, so a forecast can look too high on those days.</p>
    </>}
  </>;
}
