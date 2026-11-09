import { useMemo, useState } from 'react';
import { useCanWrite, useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { loadExpiryData, saveThresholds } from '../data/expiry';
import { listProducts } from '../data/products';
import { listSuppliers } from '../data/suppliers';
import { CATEGORY_LABEL, ExpiryCategory, RISK_LABEL, Thresholds, validateThresholds } from '../domain/expiry';
import { buildExpiryRows, emptyExpiryFilters, ExpiryFilters, filterExpiryRows, summarize } from '../domain/expiryView';
import { STATUS_LABEL } from '../domain/ledger';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

function ThresholdEditor({ initial, onSaved }: { initial: Thresholds; onSaved: () => void }) {
  const shopId = useShopId();
  const [v, setV] = useState({ critical: String(initial.critical), high: String(initial.high), moderate: String(initial.moderate) });
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function save() {
    const t = { critical: Number(v.critical), high: Number(v.high), moderate: Number(v.moderate) };
    const problem = validateThresholds(t);
    if (problem) { setErr(problem); setMsg(null); return; }
    try { await saveThresholds(shopId, t); setMsg('Saved.'); setErr(null); onSaved(); } catch (e) { setErr(toAppError(e).message); setMsg(null); }
  }
  return (
    <details className="card">
      <summary>Warning thresholds (days)</summary>
      <div className="stack">
        <div className="grid2">
          <label className="field"><span>Critical: expires within</span><input inputMode="numeric" value={v.critical} onChange={(e) => setV({ ...v, critical: e.target.value })} /></label>
          <label className="field"><span>High risk: expires within</span><input inputMode="numeric" value={v.high} onChange={(e) => setV({ ...v, high: e.target.value })} /></label>
          <label className="field"><span>Moderate: expires within</span><input inputMode="numeric" value={v.moderate} onChange={(e) => setV({ ...v, moderate: e.target.value })} /></label>
        </div>
        <p className="muted">Later than the moderate threshold counts as normal. Days are counted to the printed (or approved) expiry date.</p>
        {err && <p className="error" role="alert">{err}</p>}{msg && <p role="status">{msg}</p>}
        <button className="primary" onClick={save}>Save thresholds</button>
      </div>
    </details>
  );
}

export function ExpiryPage() {
  const shopId = useShopId();
  const canWrite = useCanWrite();
  const data = useQuery(() => loadExpiryData(shopId), [shopId]);
  const suppliers = useQuery(listSuppliers, []);
  const products = useQuery(listProducts, []);
  const [f, setF] = useState<ExpiryFilters>(emptyExpiryFilters);
  const set = (k: keyof ExpiryFilters, v: string) => setF((p) => ({ ...p, [k]: v }));

  const built = useMemo(() => (data.data ? buildExpiryRows(data.data.ledger, data.data.sales, data.data.thresholds, data.data.today) : null), [data.data]);
  const rows = useMemo(() => (built ? filterExpiryRows(built.rows, f) : []), [built, f]);
  const counts = built ? summarize(built.rows) : null;
  const atRisk = built ? built.rows.filter((r) => r.risk && (r.risk.status === 'partial_loss_risk' || r.risk.status === 'full_loss_risk') && r.category !== 'expired')
    .reduce((a, r) => a + (r.risk?.expectedUnsold ?? 0), 0) : 0;

  return <>
    <PageHeader title="Expiry Management" actions={<button onClick={data.reload}>Refresh</button>} />
    <State loading={data.loading} error={data.error} empty={false} emptyText="" onRetry={data.reload} />
    {data.data && counts && <>
      <div className="stats">
        {(['expired', 'critical', 'high', 'moderate'] as ExpiryCategory[]).map((c) => (
          <div className="card" key={c}><span className="muted">{CATEGORY_LABEL[c]}</span><strong className={c === 'expired' || c === 'critical' ? 'error' : ''}>{counts[c]}</strong><small className="muted">batches</small></div>))}
        <div className="card"><span className="muted">Estimated at risk</span><strong>{atRisk}</strong><small className="muted">packets (estimate)</small></div>
      </div>
      <p className="muted">Risk figures are estimates from recent sales, not confirmed losses. They use the printed expiry date (or an approved handling deadline) and only sellable stock.</p>
      {canWrite && <ThresholdEditor initial={data.data.thresholds} onSaved={data.reload} />}

      <div className="filters wide">
        <select aria-label="Supplier" value={f.supplierId} onChange={(e) => set('supplierId', e.target.value)}><option value="">All suppliers</option>{(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.supplier_name}</option>)}</select>
        <select aria-label="Product" value={f.productId} onChange={(e) => set('productId', e.target.value)}><option value="">All products</option>{(products.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.internal_code} {p.product_name}</option>)}</select>
        <select aria-label="Category" value={f.category} onChange={(e) => set('category', e.target.value)}><option value="">Cooked + uncooked</option><option value="cooked">Cooked</option><option value="uncooked">Uncooked</option></select>
        <select aria-label="Storage" value={f.storage} onChange={(e) => set('storage', e.target.value)}><option value="">Chilled + frozen</option><option value="chilled">Chilled</option><option value="frozen">Frozen</option></select>
        <select aria-label="Expiry period" value={f.expiryCategory} onChange={(e) => set('expiryCategory', e.target.value)}><option value="">Any expiry period</option>{(Object.keys(CATEGORY_LABEL) as ExpiryCategory[]).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}</select>
        <select aria-label="Batch status" value={f.status} onChange={(e) => set('status', e.target.value)}><option value="">Any batch status</option>{Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <button onClick={() => setF(emptyExpiryFilters)}>Clear filters</button>
      </div>

      <State loading={false} error={null} empty={rows.length === 0} emptyText={built?.rows.length ? 'No batches match these filters.' : 'No stock on hand.'} />
      <div className="table-wrap">
        {rows.length > 0 && (
          <table className="stack-mobile">
            <thead><tr><th>Product</th><th>Batch</th><th>Supplier</th><th>Storage</th><th>Left</th><th>Printed expiry</th><th>Days</th><th>Expiry</th><th>Sale-through estimate</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.batchId} className={r.category === 'expired' ? 'row-expired' : r.category === 'critical' ? 'row-expiring_soon' : ''}>
                <td className="primary" data-label="Product"><strong>{r.productName}</strong><small className="muted block">{r.productCode}</small></td>
                <td data-label="Batch">{r.batchNumber ?? '—'}</td>
                <td className="hide-sm" data-label="Supplier">{r.supplierName}</td>
                <td data-label="Storage">{r.storage}</td>
                <td data-label="Left"><strong>{r.quantityRemaining}</strong>{r.sellableQuantity !== r.quantityRemaining && <small className="muted block">{r.sellableQuantity} sellable</small>}</td>
                <td data-label="Printed expiry">{r.printedExpiry}{r.effectiveExpiry !== r.printedExpiry && <small className="warn-text block">approved deadline {r.effectiveExpiry}</small>}</td>
                <td data-label="Days left">{r.daysLeft < 0 ? `${-r.daysLeft} past` : r.daysLeft}</td>
                <td data-label="Expiry"><span className={`chip s-${r.category === 'expired' ? 'expired' : r.category}`}>{CATEGORY_LABEL[r.category]}</span>{r.batchStatus !== 'in_date' && r.batchStatus !== 'expiring_soon' && r.batchStatus !== 'expired' && <small className="muted block">{STATUS_LABEL[r.batchStatus as keyof typeof STATUS_LABEL] ?? r.batchStatus}</small>}</td>
                <td data-label="Estimate">{r.risk ? <><span className={`chip s-${r.risk.status}`}>{RISK_LABEL[r.risk.status]}</span>
                  {r.risk.expectedUnsold !== null && r.risk.status !== 'likely_to_sell' && <small className="block">≈ {r.risk.expectedUnsold} unsold</small>}
                  {r.risk.status !== 'already_expired' && <small className="muted block">{r.risk.confidence} confidence</small>}</> : <small className="muted">Not sellable now</small>}</td>
              </tr>))}</tbody>
          </table>
        )}
      </div>
    </>}
  </>;
}
