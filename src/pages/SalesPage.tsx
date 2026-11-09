import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { ScanButton } from '../components/ScanButton';
import { loadCatalog } from '../data/catalog';
import { loadPositions, previewFefo, retryPendingSales, SaleOutcome, submitSale } from '../data/sales';
import { findProduct } from '../domain/catalog';
import {
  Allocation, applyAllocations, buildSalePayload, checkSaleRow, eligiblePositions, freshSaleDraft, mergeSaleRows,
  newSaleRow, Position, SaleDraft, SaleRow, SaleRowCheck
} from '../domain/sales';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';
import { clearDraftKey, listPendingSales, loadDraftKey, PendingSale, putCache, removePendingSale, saveDraftKey } from '../lib/idb';
import { markSalePending } from '../lib/idb';
import type { Product } from '../types/db';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function withLookup(r: SaleRow, products: Product[]): SaleRow {
  const prod = findProduct(products, r.code);
  if (!prod) return { ...r, productId: null };
  const same = r.productId === prod.id;
  return { ...r, productId: prod.id, qty: r.qty === '' ? '1' : r.qty, manual: same ? r.manual : false, manualQty: same ? r.manualQty : {} };
}

function PendingSalesPanel({ tick, onChanged }: { tick: number; onChanged: () => void }) {
  const [items, setItems] = useState<PendingSale[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const refresh = useCallback(() => { listPendingSales().then(setItems).catch(() => undefined); }, []);
  useEffect(() => {
    refresh();
    window.addEventListener('outbox-changed', refresh);
    return () => window.removeEventListener('outbox-changed', refresh);
  }, [refresh, tick]);
  const open = items.filter((i) => i.status !== 'synced');
  const synced = items.filter((i) => i.status === 'synced').slice(-3).reverse();
  if (items.length === 0) return null;

  async function retry() {
    setBusy(true); setMsg(null);
    try {
      const s = await retryPendingSales();
      setMsg(`Synchronized: ${s.synced}. Already recorded (not duplicated): ${s.alreadySynced}. Rejected by the server: ${s.rejected}. Still waiting: ${s.stillPending}.`);
      onChanged();
    } catch (e) { setMsg(toAppError(e).message); } finally { setBusy(false); refresh(); }
  }
  return (
    <section className={open.length ? 'banner warn-banner' : 'banner'} aria-label="Offline sales">
      {open.length > 0 && <>
        <strong>Pending synchronization: saved on this device only. Stock has NOT been deducted yet.</strong>
        <ul>{open.map((p) => (
          <li key={p.idempotencyKey}>
            {p.summary} <small className="muted">({hhmm(p.createdAt)})</small>{' '}
            {p.status === 'rejected'
              ? <><span className="chip s-expired">Rejected</span> <small>{p.lastError}</small>{' '}
                  <button onClick={() => markSalePending(p.idempotencyKey)}>Try again</button></>
              : <span className="chip s-expiring_soon">Pending synchronization</span>}{' '}
            <button onClick={() => { if (window.confirm('Discard this sale? It was never recorded in stock and will be lost.')) void removePendingSale(p.idempotencyKey); }}>Discard</button>
          </li>))}</ul>
        <button className="primary" onClick={retry} disabled={busy}>{busy ? 'Synchronizing…' : 'Synchronize now'}</button>
      </>}
      {synced.length > 0 && <p className="muted">Recently synchronized: {synced.map((s) => s.summary).join(' · ')}</p>}
      {msg && <p role="status">{msg}</p>}
    </section>
  );
}

interface Reviewed { rows: SaleRow[]; checks: SaleRowCheck[]; plans: Allocation[][]; source: 'server' | 'estimate'; labels: Map<string, Position> }

export function SalesPage() {
  const shopId = useShopId();
  const { role } = useAuth();
  const online = useOnline();
  const canOverride = role === 'owner' || role === 'admin';
  const catalog = useQuery(() => loadCatalog(shopId), [shopId]);
  const stock = useQuery(() => loadPositions(shopId), [shopId]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [draft, setDraft] = useState<SaleDraft | null>(null);
  const [phase, setPhase] = useState<'edit' | 'confirm' | 'saving' | 'done'>('edit');
  const [showErrors, setShowErrors] = useState(false);
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [outcome, setOutcome] = useState<SaleOutcome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const draftKey = `${shopId}:sale`;

  useEffect(() => { if (stock.data) setPositions(stock.data.positions); }, [stock.data]);
  useEffect(() => {
    let alive = true;
    loadDraftKey<SaleDraft>(draftKey).then((d) => { if (alive) setDraft(d ?? freshSaleDraft()); }).catch(() => alive && setDraft(freshSaleDraft()));
    return () => { alive = false; };
  }, [draftKey]);
  // The draft is stored on this device only. It is NOT a recorded sale.
  useEffect(() => { if (draft && phase === 'edit') saveDraftKey(draftKey, draft).catch(() => undefined); }, [draft, phase, draftKey]);

  const products = catalog.data?.products ?? [];
  const productMap = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const stale = online ? stock.data?.fromCache : true;

  if (!draft) return <><PageHeader title="Record Sales" /><p className="muted">Loading…</p></>;

  const updRow = (key: string, p: Partial<SaleRow>) => setDraft((d) => (d ? { ...d, rows: d.rows.map((r) => (r.key === key ? { ...r, ...p } : r)) } : d));
  const lookup = (key: string, code?: string) =>
    setDraft((d) => (d ? { ...d, rows: d.rows.map((r) => (r.key === key ? withLookup(code !== undefined ? { ...r, code } : r, products) : r)) } : d));
  const check = (r: SaleRow) => checkSaleRow(r, { product: r.productId ? productMap.get(r.productId) ?? null : null, positions, canOverride });
  const checks = draft.rows.map(check);

  async function review() {
    if (!draft) return;
    setNotice(null);
    const resolved = draft.rows.filter((r) => r.code || r.productId || r.qty).map((r) => (r.code && !r.productId ? withLookup(r, products) : r));
    setShowErrors(true);
    if (resolved.length === 0) { setNotice('Add at least one product.'); return; }
    const { rows, conflicts } = mergeSaleRows(resolved);
    setDraft({ ...draft, rows });
    const cs = rows.map(check);
    if (conflicts.length > 0) { setNotice('A product appears twice and one row uses a manual batch. Combine them into one row.'); return; }
    if (cs.some((c) => c.errors.length > 0)) return;

    let plans: Allocation[][] = cs.map((c) => c.allocations);
    let source: Reviewed['source'] = 'estimate';
    if (navigator.onLine) {
      try {
        plans = await Promise.all(rows.map(async (r, i) => {
          if (r.manual) return cs[i].allocations;
          const p = await previewFefo(shopId, r.productId as string, Number(r.qty));
          if (p.shortfall > 0) throw new Error(`Stock changed: only ${Number(r.qty) - p.shortfall} packets of ${productMap.get(r.productId as string)?.product_name} are available now.`);
          return p.allocations;
        }));
        source = 'server';
      } catch (e) {
        const ae = toAppError(e);
        if (!ae.offline) { setNotice(ae.message); stock.reload(); return; }
      }
    }
    setReviewed({ rows, checks: cs, plans, source, labels: new Map(positions.map((p) => [`${p.batch_id}|${p.location_id}`, p])) });
    setPhase('confirm');
  }

  async function confirm() {
    if (!draft || !reviewed) return;
    setPhase('saving'); setNotice(null);
    try {
      const payload = buildSalePayload(shopId, draft, reviewed.rows, reviewed.checks);
      const total = reviewed.rows.reduce((a, r) => a + Number(r.qty), 0);
      const o = await submitSale(payload, `${reviewed.rows.length} line(s) · ${total} packets`);
      if (o.kind === 'rejected') { setNotice(`Not recorded: ${o.message}`); setPhase('edit'); stock.reload(); return; }
      await clearDraftKey(draftKey).catch(() => undefined);
      if (o.kind === 'confirmed') stock.reload();
      else {
        // Keep this device's stock figures honest for further offline sales (an estimate, flagged as stale).
        const next = applyAllocations(positions, reviewed.plans.flat());
        setPositions(next);
        putCache(`${shopId}:positions`, { positions: next, loadedAt: stock.data?.loadedAt ?? new Date().toISOString() }).catch(() => undefined);
      }
      setOutcome(o); setPhase('done'); setTick((t) => t + 1);
    } catch (e) { setNotice(`${toAppError(e).message} Your entries are still on screen.`); setPhase('edit'); }
  }

  function startNext() {
    setDraft(freshSaleDraft()); setOutcome(null); setReviewed(null); setShowErrors(false); setNotice(null); setPhase('edit');
  }

  const label = (p?: Position, a?: Allocation) => `${a?.locationName ?? p?.location_name ?? ''} · batch ${a?.batchNumber ?? p?.supplier_batch_number ?? '(no number)'} · exp ${a?.expiry ?? p?.effective_expiry ?? ''}`;

  if (phase === 'done' && outcome) {
    return <>
      <PageHeader title="Record Sales" />
      {outcome.kind === 'confirmed' ? (
        <div className="banner ok-banner" role="status">
          <strong>Recorded and confirmed by the database.</strong>{' '}
          {outcome.result.duplicate ? 'This sale had already been recorded; nothing was deducted twice.' : `${outcome.result.total_packets} packets deducted from stock.`}
          <ul>{outcome.result.items.map((it) => (
            <li key={it.product_id}><strong>{productMap.get(it.product_id)?.product_name ?? 'Product'}</strong> × {it.quantity}
              {it.allocations.map((a, i) => <div key={i} className="alloc">from {label(reviewed?.labels.get(`${a.batch_id}|${a.location_id}`), undefined)} → {a.quantity} (exp {a.expiry})</div>)}
            </li>))}</ul>
        </div>
      ) : outcome.kind === 'queued' ? (
        <div className="banner warn-banner" role="alert">
          <strong>Pending synchronization. NOT recorded in stock yet.</strong> {outcome.reason} The sale is stored on this device only. The server will re-check stock when it syncs and may reject it if the stock was sold elsewhere.
        </div>
      ) : null}
      <PendingSalesPanel tick={tick} onChanged={stock.reload} />
      <button className="primary" onClick={startNext}>Record another sale</button>
    </>;
  }

  if ((phase === 'confirm' || phase === 'saving') && reviewed) {
    const warns = reviewed.checks.flatMap((c, i) => c.warnings.map((w) => `${productMap.get(reviewed.rows[i].productId as string)?.product_name}: ${w}`));
    const total = reviewed.rows.reduce((a, r) => a + Number(r.qty), 0);
    return <>
      <PageHeader title="Confirm sale" />
      <div className="card stack">
        {reviewed.rows.map((r, i) => (
          <div key={r.key}>
            <strong>{productMap.get(r.productId as string)?.product_name}</strong> × {r.qty}{r.manual && <span className="chip s-on_hold"> manual batch</span>}
            {reviewed.plans[i].map((a, j) => <div key={j} className="alloc">{a.quantity} from {a.locationName} · batch {a.batchNumber ?? '(no number)'} · exp {a.expiry}</div>)}
            {r.manual && <small className="muted block">Reason: {r.reason}</small>}
          </div>))}
        <p><strong>{reviewed.rows.length}</strong> line(s), <strong>{total}</strong> packets in total.</p>
        {reviewed.source === 'estimate' && <div className="banner warn-banner">This allocation is an estimate from stock figures{stock.data ? ` loaded at ${hhmm(stock.data.loadedAt)}` : ''}. The server re-checks it when the sale is recorded or synchronized.</div>}
        {warns.length > 0 && <div className="banner warn-banner"><strong>Warnings</strong><ul>{warns.map((w) => <li key={w}>{w}</li>)}</ul></div>}
        <p className="muted">{online ? 'All lines are deducted together or not at all.' : 'You are offline: this will be saved on this device as Pending synchronization.'}</p>
        <div className="row">
          <button className="primary" onClick={confirm} disabled={phase === 'saving'}>{phase === 'saving' ? 'Saving…' : 'Confirm sale'}</button>
          <button onClick={() => setPhase('edit')} disabled={phase === 'saving'}>Back to edit</button>
        </div>
      </div>
    </>;
  }

  const totalQty = draft.rows.reduce((a, r) => a + (/^\d+$/.test(r.qty) ? Number(r.qty) : 0), 0);
  return <>
    <PageHeader title="Record Sales" />
    <PendingSalesPanel tick={tick} onChanged={stock.reload} />
    {stale && <div className="banner warn-banner" role="status">
      {online ? 'Showing stock saved on this device' : 'You are offline.'}{stock.data ? ` (as of ${hhmm(stock.data.loadedAt)})` : ''} Availability may be out of date. The server re-checks every sale when it is recorded or synchronized.
    </div>}
    {catalog.data?.fromCache && <div className="banner">Using the product list saved on this device.</div>}
    <State loading={catalog.loading || stock.loading} error={catalog.error ?? stock.error} empty={false} emptyText="" onRetry={() => { catalog.reload(); stock.reload(); }} />
    {notice && <div className="banner error-banner" role="alert">{notice}</div>}

    {draft.rows.map((r, i) => {
      const c = checks[i];
      const product = r.productId ? productMap.get(r.productId) : undefined;
      const elig = r.productId ? eligiblePositions(positions, r.productId) : [];
      return (
        <div className="card stack batch-row" key={r.key}>
          <div className="row between">
            <strong>{product ? product.product_name : `Row ${i + 1}`}</strong>
            <span className="row">
              {showErrors && <span className={c.errors.length ? 'chip s-expired' : 'chip s-in_date'}>{c.errors.length ? 'Check' : 'OK'}</span>}
              <button onClick={() => setDraft({ ...draft, rows: draft.rows.filter((x) => x.key !== r.key) })} disabled={draft.rows.length === 1 && !r.code}>Remove</button>
            </span>
          </div>
          <div className="pair">
            <label className="field"><span>Code or barcode</span>
              <div className="row nowrap">
                <input value={r.code} inputMode="numeric" autoComplete="off"
                  onChange={(e) => updRow(r.key, { code: e.target.value, productId: null })}
                  onBlur={() => r.code && lookup(r.key)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); lookup(r.key); } }} />
                <ScanButton onCode={(code) => lookup(r.key, code)} />
              </div>
            </label>
            <label className="field"><span>Packets sold</span>
              <input inputMode="numeric" value={r.qty} onChange={(e) => updRow(r.key, { qty: e.target.value })} />
            </label>
          </div>
          {product
            ? <p className="muted">{product.category} · {product.default_storage_condition} · <strong>{c.available}</strong> sellable packet(s) in {elig.length} batch(es)</p>
            : r.code ? <p className="muted">Not registered. <Link to="/products">Register it</Link></p> : null}
          {!r.manual && c.allocations.map((a, j) => (
            <div key={`${a.batchId}${a.locationId}`} className={j === 0 ? 'alloc first' : 'alloc'}>{a.quantity} from {a.locationName} · batch {a.batchNumber ?? '(no number)'} · exp {a.expiry}{j === 0 ? ' (first expiry)' : ''}</div>))}
          {product && canOverride && (
            <button type="button" onClick={() => updRow(r.key, { manual: !r.manual })}>{r.manual ? 'Use automatic FEFO' : 'Choose batch manually'}</button>)}
          {r.manual && product && (
            <div className="stack">
              <p className="warn-text">Manual choice is recorded with your name and reason. Only sellable batches are listed.</p>
              {elig.map((p) => (
                <label key={`${p.batch_id}${p.location_id}`} className="field"><span>{label(p)} · {p.quantity} available</span>
                  <input inputMode="numeric" value={r.manualQty[`${p.batch_id}|${p.location_id}`] ?? ''}
                    onChange={(e) => updRow(r.key, { manualQty: { ...r.manualQty, [`${p.batch_id}|${p.location_id}`]: e.target.value } })} /></label>))}
              <label className="field"><span>Reason for manual choice (required)</span><input value={r.reason} onChange={(e) => updRow(r.key, { reason: e.target.value })} /></label>
            </div>)}
          {showErrors && c.errors.map((e) => <p key={e} className="error" role="alert">{e}</p>)}
          {c.warnings.map((w) => <p key={w} className="warn-text">⚠ {w}</p>)}
        </div>
      );
    })}

    <div className="sticky-actions">
      <div className="row between">
        <span className="muted">{draft.rows.length} row(s) · {totalQty} packets</span>
        <span className="row">
          <button onClick={() => setDraft({ ...draft, rows: [...draft.rows, newSaleRow()] })}>+ Row</button>
          <button className="primary" onClick={review} disabled={catalog.loading || stock.loading}>Review &amp; record</button>
        </span>
      </div>
    </div>
  </>;
}
