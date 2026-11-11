import { useMemo, useState } from 'react';
import { useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { fetchLedger } from '../data/ledger';
import { loadForecasts } from '../data/forecast';
import { BatchRisk, DEFAULT_RISK_CONFIG, recommendations, RISK_CLASS_LABEL, RiskClass, RiskConfig, simulateBatches } from '../domain/batchSim';
import { Confidence } from '../domain/expiry';
import { LedgerRow, STATUS_LABEL } from '../domain/ledger';
import { useQuery } from '../hooks/useQuery';

const CHIP: Record<RiskClass, string> = { expired: 's-expired', high_risk: 's-critical', potential_partial: 's-high', likely_to_sell: 's-likely_to_sell', approaching: 's-moderate', normal: 's-normal' };
const KEY = 'stocker.risk.cfg';
const loadCfg = (): RiskConfig => { try { return { ...DEFAULT_RISK_CONFIG, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return DEFAULT_RISK_CONFIG; } };
const r1 = (n: number) => (Math.round(n * 10) / 10).toString();

interface Row { r: LedgerRow; risk: BatchRisk; confidence: Confidence | null; tips: string[] }

export function ExpiryRiskPage() {
  const shopId = useShopId();
  const fc = useQuery(() => loadForecasts(shopId), [shopId]);
  const ledger = useQuery(fetchLedger, []);
  const [cfgIn, setCfgIn] = useState(() => { const c = loadCfg(); return { partial: String(Math.round(c.partialShare * 100)), high: String(Math.round(c.highShare * 100)) }; });
  const [risk, setRisk] = useState(''); const [supplier, setSupplier] = useState(''); const [product, setProduct] = useState('');
  const [cfgErr, setCfgErr] = useState<string | null>(null);
  const [cfg, setCfg] = useState<RiskConfig>(loadCfg);

  const built = useMemo(() => {
    if (!fc.data || !ledger.data) return null;
    const approaching = ledger.data[0]?.expiry_warning_days ?? 7;
    const config = { ...cfg, approachingDays: approaching };
    const forecasts = new Map(fc.data.forecasts.map((f) => [f.productId, f]));
    const stock = ledger.data.filter((r) => r.quantity_remaining > 0 && r.batch_status !== 'discarded');
    const rows: Row[] = [];
    const unavailable: LedgerRow[] = [];
    const byProduct = new Map<string, LedgerRow[]>();
    for (const r of stock) (byProduct.get(r.product_id) ?? byProduct.set(r.product_id, []).get(r.product_id) as LedgerRow[]).push(r);
    for (const [pid, list] of byProduct) {
      const f = forecasts.get(pid);
      const supply = list.filter((r) => r.batch_status === 'expired' || (r.eligible_for_sale && (r.sellable_quantity ?? r.quantity_remaining) > 0));
      unavailable.push(...list.filter((r) => !supply.includes(r)));
      const sold = fc.data.soldToday[pid] ?? 0;
      const demand = f && f.method !== 'none' ? {
        expected: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.expected - sold) : x.expected)),
        low: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.low - sold) : x.low)), high: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.high - sold) : x.high))
      } : null;
      const sims = supply.map((r) => ({
        id: r.batch_id, daysLeft: r.days_to_expiry, receivedDate: r.delivery_date, unitCost: r.purchase_cost_per_packet ?? null, storage: r.storage_condition,
        quantity: r.batch_status === 'expired' ? r.quantity_remaining : (r.sellable_quantity ?? r.quantity_remaining)
      }));
      for (const res of simulateBatches(sims, demand, config)) {
        const r = supply.find((x) => x.batch_id === res.id) as LedgerRow;
        const sim = sims.find((x) => x.id === res.id)!;
        rows.push({ r, risk: res, confidence: demand && f ? f.confidence : null, tips: recommendations(res, sim) });
      }
    }
    rows.sort((a, b) => a.r.days_to_expiry - b.r.days_to_expiry);
    return { rows, unavailable, approaching };
  }, [fc.data, ledger.data, cfg]);

  const shown = built?.rows.filter((x) => (!risk || x.risk.riskClass === risk) && (!supplier || x.r.supplier_id === supplier) && (!product || x.r.product_id === product)) ?? [];
  const atRisk = built?.rows.filter((x) => x.risk.riskClass === 'high_risk' || x.risk.riskClass === 'potential_partial') ?? [];
  const priced = atRisk.filter((x) => x.risk.lossValue !== null);
  const expired = built?.rows.filter((x) => x.risk.riskClass === 'expired') ?? [];
  const suppliers = [...new Map((built?.rows ?? []).map((x) => [x.r.supplier_id, x.r.supplier_name])).entries()];
  const products = [...new Map((built?.rows ?? []).map((x) => [x.r.product_id, x.r.product_name])).entries()];

  function saveCfg() {
    const p = Number(cfgIn.partial) / 100, h = Number(cfgIn.high) / 100;
    if (!(p > 0 && p < h && h <= 1)) { setCfgErr('Partial-loss share must be above 0 and below the high-risk share (which can be at most 100%).'); return; }
    const next = { ...DEFAULT_RISK_CONFIG, partialShare: p, highShare: h };
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* stays for this session */ }
    setCfg(next); setCfgErr(null);
  }

  return <>
    <PageHeader title="Expiry-Risk Analysis" actions={<button onClick={() => { fc.reload(); ledger.reload(); }}>Refresh</button>} />
    <State loading={fc.loading || ledger.loading} error={fc.error ?? ledger.error} empty={false} emptyText="" onRetry={() => { fc.reload(); ledger.reload(); }} />
    {built && fc.data && <>
      <div className="banner">Forecast demand is run against each real batch in FEFO order. Expired, held, recalled, unverified and quarantined stock is never counted as sellable, and printed expiry dates are never changed. Forecast confidence is capped at <strong>{fc.data.cap === 'none' ? 'no forecast' : fc.data.cap}</strong>.</div>
      <div className="stats">
        <div className="card"><span className="muted">Batches at risk</span><strong>{atRisk.length}</strong><small className="muted">high risk or potential partial</small></div>
        <div className="card"><span className="muted">Expected unsold</span><strong>{r1(atRisk.reduce((a, x) => a + (x.risk.expectedRemaining ?? 0), 0))}</strong><small className="muted">packets (estimate)</small></div>
        <div className="card"><span className="muted">Value at risk</span><strong>{r1(priced.reduce((a, x) => a + (x.risk.lossValue ?? 0), 0))}</strong><small className="muted">at purchase cost · {priced.length} of {atRisk.length} batches have a cost</small></div>
        <div className="card"><span className="muted">Already expired</span><strong className={expired.length ? 'error' : ''}>{expired.length}</strong><small className="muted">batches · {expired.reduce((a, x) => a + x.r.quantity_remaining, 0)} packets</small></div>
      </div>

      <details className="card"><summary>Classification settings</summary>
        <div className="stack">
          <div className="grid2">
            <label className="field"><span>Potential partial expiry when expected unsold is at least (% of batch)</span><input inputMode="numeric" value={cfgIn.partial} onChange={(e) => setCfgIn({ ...cfgIn, partial: e.target.value })} /></label>
            <label className="field"><span>High expiry risk when expected unsold is at least (% of batch)</span><input inputMode="numeric" value={cfgIn.high} onChange={(e) => setCfgIn({ ...cfgIn, high: e.target.value })} /></label>
          </div>
          <p className="muted">"Approaching expiry" uses the moderate threshold from the Expiry Monitor ({built.approaching} days). Settings are kept on this device.</p>
          {cfgErr && <p className="error" role="alert">{cfgErr}</p>}
          <button className="primary" onClick={saveCfg}>Apply</button>
        </div>
      </details>

      <div className="filters wide">
        <select aria-label="Risk class" value={risk} onChange={(e) => setRisk(e.target.value)}><option value="">All risk classes</option>{(Object.keys(RISK_CLASS_LABEL) as RiskClass[]).map((k) => <option key={k} value={k}>{RISK_CLASS_LABEL[k]}</option>)}</select>
        <select aria-label="Supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)}><option value="">All suppliers</option>{suppliers.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
        <select aria-label="Product" value={product} onChange={(e) => setProduct(e.target.value)}><option value="">All products</option>{products.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
      </div>

      <State loading={false} error={null} empty={shown.length === 0} emptyText={built.rows.length ? 'No batches match these filters.' : 'No stock on hand.'} />
      <div className="table-wrap">
        {shown.length > 0 && (
          <table className="stack-mobile">
            <thead><tr><th>Product</th><th>Batch</th><th>Supplier</th><th>Packets</th><th>Printed expiry</th><th>Days left</th><th>Forecast sold before expiry</th><th>Expected left at expiry</th><th>Value at risk</th><th>Risk</th></tr></thead>
            <tbody>{shown.map(({ r, risk: k, confidence, tips }) => (
              <tr key={r.batch_id} className={k.riskClass === 'expired' || k.riskClass === 'high_risk' ? 'row-expired' : k.riskClass === 'potential_partial' ? 'row-expiring_soon' : ''}>
                <td className="primary" data-label="Product"><strong>{r.product_name}</strong><small className="muted block">{r.product_code}</small></td>
                <td data-label="Batch">{r.supplier_batch_number ?? '—'}</td>
                <td className="hide-sm" data-label="Supplier">{r.supplier_name}</td>
                <td data-label="Packets">{k.riskClass === 'expired' ? r.quantity_remaining : (r.sellable_quantity ?? r.quantity_remaining)}</td>
                <td data-label="Printed expiry">{r.printed_expiry_date}{r.effective_expiry && r.effective_expiry !== r.printed_expiry_date && <small className="warn-text block">approved deadline {r.effective_expiry}</small>}</td>
                <td data-label="Days left">{r.days_to_expiry < 0 ? `${-r.days_to_expiry} past` : r.days_to_expiry}</td>
                <td className="hide-sm" data-label="Forecast sold">{k.soldBeforeExpiry === null ? '—' : r1(k.soldBeforeExpiry)}</td>
                <td data-label="Left at expiry">{k.expectedRemaining === null ? <span className="muted">no forecast</span> : <><strong>{r1(k.expectedRemaining)}</strong>{k.estimated && k.bestCase !== null && <small className="muted block">{r1(k.bestCase)}–{r1(k.worstCase as number)}</small>}</>}</td>
                <td className="hide-sm" data-label="Value at risk">{k.lossValue === null ? (k.estimated ? <small className="muted">cost unknown</small> : '—') : r1(k.lossValue)}</td>
                <td data-label="Risk"><span className={`chip ${CHIP[k.riskClass]}`}>{RISK_CLASS_LABEL[k.riskClass]}</span>
                  {confidence && <small className="muted block">{confidence} confidence</small>}
                  {tips.length > 0 && <details><summary>Suggestions</summary><ul>{tips.map((t) => <li key={t}><small>{t}</small></li>)}</ul></details>}</td>
              </tr>))}</tbody>
          </table>
        )}
      </div>
      {built.unavailable.length > 0 && <>
        <h2>Not counted as sellable</h2>
        <ul className="list">{built.unavailable.map((r) => <li key={r.batch_id} className="card row between"><span>{r.product_name} · batch {r.supplier_batch_number ?? '—'}<small className="muted block">{r.quantity_remaining} packets · expires {r.printed_expiry_date}</small></span><span className={`chip s-${r.batch_status}`}>{STATUS_LABEL[r.batch_status]}</span></li>)}</ul>
      </>}
      <p className="muted">These are estimates from forecast demand, not confirmed losses. Value is at purchase cost where a cost was recorded; it is not audited accounting data.</p>
    </>}
  </>;
}
