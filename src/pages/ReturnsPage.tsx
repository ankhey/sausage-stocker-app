import { useMemo, useState } from 'react';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { Field, PageHeader, State } from '../components/ui';
import { PositionSelect, posKey } from '../components/PositionSelect';
import { fetchLedger } from '../data/ledger';
import {
  completeSupplierReturn, listExpiryProcessing, listLocations, listReturns, processExpiry, recordCustomerReturn,
  recordSupplierReturn, resolveCustomerReturn, ReturnRow
} from '../data/ops';
import { loadPositions } from '../data/sales';
import { batchLabel, LedgerRow } from '../domain/ledger';
import { can } from '../domain/permissions';
import { isIsoDate, todayIso, uid } from '../domain/receipt';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

type Tab = 'customer' | 'supplier' | 'expiry' | 'log';
const qtyError = (q: string) => (!/^\d+$/.test(q.trim()) || Number(q) < 1 ? 'Quantity must be a whole number of packets, 1 or more.' : null);

function useSubmit(onSuccess: () => void) {
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<string>) => {
    setMsg(null); setErr(null); setBusy(true);
    try { setMsg(await fn()); onSuccess(); } catch (e) { setErr(`Not saved: ${toAppError(e).message}`); } finally { setBusy(false); }
  };
  return { busy, msg, err, run, setErr };
}
const Banners = ({ msg, err }: { msg: string | null; err: string | null }) => <>
  {msg && <div className="banner ok-banner" role="status">{msg}</div>}
  {err && <div className="banner error-banner" role="alert">{err}</div>}
</>;

function BatchSelect({ rows, value, onChange }: { rows: LedgerRow[]; value: string; onChange: (id: string) => void }) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => { const s = q.trim().toLowerCase(); return (s ? rows.filter((r) => `${r.product_code} ${batchLabel(r)}`.toLowerCase().includes(s)) : rows).slice(0, 200); }, [rows, q]);
  return (
    <div className="field"><span>Original batch</span>
      <input type="search" placeholder="Filter by product, code or batch" aria-label="Filter batches" value={q} onChange={(e) => setQ(e.target.value)} />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Original batch">
        <option value="">— choose —</option>
        {shown.map((r) => <option key={r.batch_id} value={r.batch_id}>{r.product_code} {batchLabel(r)} · delivered {r.delivery_date}</option>)}
      </select>
    </div>
  );
}

function CustomerReturnForm({ rows, onDone }: { rows: LedgerRow[]; onDone: () => void }) {
  const shopId = useShopId();
  const [batch, setBatch] = useState(''); const [qty, setQty] = useState(''); const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState(''); const [cond, setCond] = useState('unopened'); const [action, setAction] = useState('');
  const [key, setKey] = useState(uid()); const [show, setShow] = useState(false);
  const s = useSubmit(onDone);
  const errors = [!batch && 'Choose the original batch.', qtyError(qty), !isIsoDate(date) && 'Return date is not valid.', !reason.trim() && 'A reason is required.'].filter(Boolean) as string[];
  return (
    <div className="card stack">
      <p className="muted">Returned food goes into <strong>quarantine</strong> (return-processing freezer). It is never added back to saleable stock automatically. An owner or admin decides later.</p>
      <BatchSelect rows={rows} value={batch} onChange={setBatch} />
      <div className="pair"><Field label="Packets returned"><input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        <Field label="Return date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
      <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <div className="pair">
        <Field label="Condition on return"><select value={cond} onChange={(e) => setCond(e.target.value)}><option value="unopened">Unopened</option><option value="opened">Opened</option><option value="damaged">Damaged</option><option value="unknown">Unknown</option></select></Field>
        <Field label="Action taken"><input value={action} onChange={(e) => setAction(e.target.value)} placeholder="e.g. refunded" /></Field>
      </div>
      {show && errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
      <Banners msg={s.msg} err={s.err} />
      <button className="primary" disabled={s.busy} onClick={() => { setShow(true); if (errors.length) return;
        void s.run(async () => { const r = await recordCustomerReturn(shopId, key, batch, Number(qty), date, reason.trim(), cond, action);
          setBatch(''); setQty(''); setReason(''); setAction(''); setKey(uid()); setShow(false);
          return r.duplicate ? 'Already recorded; nothing was added twice.' : 'Return recorded and placed in quarantine.'; }); }}>{s.busy ? 'Saving…' : 'Record customer return'}</button>
    </div>
  );
}

function SupplierReturnForm({ positions, onDone }: { positions: ReturnType<typeof usePos>; onDone: () => void }) {
  const shopId = useShopId();
  const [posK, setPosK] = useState(''); const [qty, setQty] = useState(''); const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState(''); const [ref, setRef] = useState(''); const [key, setKey] = useState(uid()); const [show, setShow] = useState(false);
  const s = useSubmit(onDone);
  const pos = positions.find((p) => posKey(p) === posK);
  const errors = [!pos && 'Choose the batch and location.', qtyError(qty), pos && !qtyError(qty) && Number(qty) > pos.quantity && `Only ${pos.quantity} packets are held there.`, !reason.trim() && 'A reason is required.'].filter(Boolean) as string[];
  return (
    <div className="card stack">
      <p className="muted">Stock returned to the supplier leaves your inventory through an audited movement.</p>
      <PositionSelect positions={positions} value={posK} onChange={setPosK} />
      <div className="pair"><Field label="Packets"><input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        <Field label="Return date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field></div>
      <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <Field label="Supplier reference"><input value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
      {show && errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
      <Banners msg={s.msg} err={s.err} />
      <button className="primary" disabled={s.busy} onClick={() => { setShow(true); if (errors.length || !pos) return;
        void s.run(async () => { const r = await recordSupplierReturn(shopId, key, pos.batch_id, pos.location_id, Number(qty), date, reason.trim(), ref);
          setPosK(''); setQty(''); setReason(''); setRef(''); setKey(uid()); setShow(false);
          return r.duplicate ? 'Already recorded.' : 'Supplier return recorded (status: processing).'; }); }}>{s.busy ? 'Saving…' : 'Record supplier return'}</button>
    </div>
  );
}

function ExpiryForm({ positions, onDone }: { positions: ReturnType<typeof usePos>; onDone: () => void }) {
  const shopId = useShopId();
  const unsellable = positions.filter((p) => !p.sale_eligible);
  const [posK, setPosK] = useState(''); const [qty, setQty] = useState(''); const [reason, setReason] = useState('');
  const [decision, setDecision] = useState<'dispose' | 'return_to_supplier'>('dispose'); const [notes, setNotes] = useState('');
  const [key, setKey] = useState(uid()); const [show, setShow] = useState(false);
  const s = useSubmit(onDone);
  const pos = unsellable.find((p) => posKey(p) === posK);
  const errors = [!pos && 'Choose a batch that is expired or otherwise not sellable.', qtyError(qty), pos && !qtyError(qty) && Number(qty) > pos.quantity && `Only ${pos.quantity} packets are held there.`, !reason.trim() && 'A processing reason is required.'].filter(Boolean) as string[];
  return (
    <div className="card stack">
      <p className="muted">Only batches that are expired, held, recalled, unverified or in quarantine are listed. Still-saleable stock must be recorded as wastage on the Adjustments page.</p>
      <PositionSelect positions={unsellable} value={posK} onChange={setPosK} label="Batch to process" />
      {pos && <p className="warn-text">Not sellable: {pos.ineligible_reason}. Printed expiry {pos.printed_expiry_date}.</p>}
      <div className="pair"><Field label="Packets"><input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        <Field label="Decision"><select value={decision} onChange={(e) => setDecision(e.target.value as typeof decision)}><option value="dispose">Dispose</option><option value="return_to_supplier">Return to supplier</option></select></Field></div>
      <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <Field label="Notes"><input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      {show && errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
      <Banners msg={s.msg} err={s.err} />
      <button className="primary" disabled={s.busy} onClick={() => { setShow(true); if (errors.length || !pos) return;
        void s.run(async () => { const r = await processExpiry(shopId, key, pos.batch_id, pos.location_id, Number(qty), reason.trim(), decision, notes);
          setPosK(''); setQty(''); setReason(''); setNotes(''); setKey(uid()); setShow(false);
          return r.duplicate ? 'Already recorded.' : 'Expiry processing recorded.'; }); }}>{s.busy ? 'Saving…' : 'Record expiry processing'}</button>
    </div>
  );
}

function ResolvePanel({ ret, locations, label, onDone }: { ret: ReturnRow; locations: { id: string; name: string; saleable: boolean }[]; label: string; onDone: () => void }) {
  const [outcome, setOutcome] = useState<'release' | 'dispose'>('dispose'); const [to, setTo] = useState(''); const [note, setNote] = useState('');
  const [date, setDate] = useState(''); const [src, setSrc] = useState('');
  const s = useSubmit(onDone);
  return (
    <div className="card stack">
      <strong>{label}</strong><small className="muted">{ret.quantity} packets · {ret.reason}{ret.condition ? ` · ${ret.condition}` : ''}</small>
      <div className="row"><label className="check"><input type="radio" checked={outcome === 'dispose'} onChange={() => setOutcome('dispose')} /> Dispose</label>
        <label className="check"><input type="radio" checked={outcome === 'release'} onChange={() => setOutcome('release')} /> Release to saleable stock</label></div>
      {outcome === 'release' && <>
        <p className="warn-text">Only release after verifying the food-safety condition. The printed expiry is not extended.</p>
        <Field label="Release to"><select value={to} onChange={(e) => setTo(e.target.value)}><option value="">— choose —</option>{locations.filter((l) => l.saleable).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <div className="pair"><Field label="Approved use-by (if thawing)"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field><Field label="Source of that rule"><input value={src} onChange={(e) => setSrc(e.target.value)} /></Field></div></>}
      <Field label="Note recording your decision (required)"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <Banners msg={s.msg} err={s.err} />
      <button className="primary" disabled={s.busy} onClick={() => {
        if (!note.trim()) { s.setErr('A note recording the decision is required.'); return; }
        if (outcome === 'release' && !to) { s.setErr('Choose a saleable destination.'); return; }
        if (!!date !== !!src.trim()) { s.setErr('Give the approved use-by date and its source together, or neither.'); return; }
        void s.run(async () => { await resolveCustomerReturn(ret.id, outcome, outcome === 'release' ? to : null, note.trim(), date || null, src.trim() || null); return 'Decision recorded.'; }); }}>{s.busy ? 'Saving…' : 'Record decision'}</button>
    </div>
  );
}

function usePos(shopId: string) {
  const q = useQuery(() => loadPositions(shopId), [shopId]);
  return Object.assign(q.data?.positions ?? [], { _q: q });
}

export function ReturnsPage() {
  const shopId = useShopId();
  const { role } = useAuth();
  const online = useOnline();
  const [tab, setTab] = useState<Tab>('customer');
  const ledger = useQuery(fetchLedger, []);
  const returns = useQuery(listReturns, []);
  const processed = useQuery(listExpiryProcessing, []);
  const locs = useQuery(listLocations, []);
  const positions = usePos(shopId);
  const q = positions._q;
  const labels = useMemo(() => new Map((ledger.data ?? []).map((r) => [r.batch_id, batchLabel(r)])), [ledger.data]);
  const refresh = () => { ledger.reload(); returns.reload(); processed.reload(); q.reload(); };
  const tabs: [Tab, string, boolean][] = [
    ['customer', 'Customer return', can(role, 'customer_return')], ['supplier', 'Supplier return', can(role, 'supplier_return')],
    ['expiry', 'Expiry processing', can(role, 'expiry_process')], ['log', 'Records', true]
  ];
  const visible = tabs.filter((t) => t[2]);

  return <>
    <PageHeader title="Returns & Processing" />
    {!online && <div className="banner warn-banner" role="status">You are offline. Returns and processing need a connection.</div>}
    <div className="row" role="tablist">{visible.map(([id, name]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'primary' : ''} onClick={() => setTab(id)}>{name}</button>)}</div>
    <State loading={ledger.loading || q.loading} error={ledger.error ?? q.error} empty={false} emptyText="" onRetry={refresh} />
    {tab === 'customer' && <CustomerReturnForm rows={ledger.data ?? []} onDone={refresh} />}
    {tab === 'supplier' && <SupplierReturnForm positions={positions} onDone={refresh} />}
    {tab === 'expiry' && <ExpiryForm positions={positions} onDone={refresh} />}
    {tab === 'log' && <>
      <h2>Quarantined customer returns</h2>
      {(returns.data ?? []).filter((r) => r.kind === 'customer' && r.status === 'quarantined').length === 0 && <p className="muted">None waiting.</p>}
      {(returns.data ?? []).filter((r) => r.kind === 'customer' && r.status === 'quarantined').map((r) => can(role, 'adjust')
        ? <ResolvePanel key={r.id} ret={r} locations={locs.data ?? []} label={labels.get(r.batch_id) ?? 'Batch'} onDone={refresh} />
        : <div key={r.id} className="banner warn-banner">{labels.get(r.batch_id)}: {r.quantity} packets waiting for an owner or admin to decide.</div>)}
      <h2>All returns</h2>
      <State loading={returns.loading} error={returns.error} empty={returns.data?.length === 0} emptyText="No returns recorded." onRetry={returns.reload} />
      <ul className="list">{(returns.data ?? []).map((r) => (
        <li key={r.id} className="card">
          <div className="row between"><strong>{r.kind === 'customer' ? 'Customer' : 'Supplier'} return · {r.quantity} packets</strong><span className={`chip ${r.status === 'quarantined' ? 's-quarantined' : r.status === 'processing' ? 's-expiring_soon' : 's-in_date'}`}>{r.status}</span></div>
          <small className="muted block">{labels.get(r.batch_id) ?? 'Batch'} · {r.return_date}{r.reference ? ` · ref ${r.reference}` : ''}</small>
          <small className="block">{r.reason}</small>
          {r.resolution_note && <small className="muted block">Decision: {r.resolution_note}</small>}
          {r.kind === 'supplier' && r.status === 'processing' && can(role, 'supplier_return') &&
            <button onClick={async () => { try { await completeSupplierReturn(r.id, ''); refresh(); } catch (e) { window.alert(toAppError(e).message); } }}>Mark completed</button>}
        </li>))}</ul>
      <h2>Expiry processing</h2>
      <State loading={processed.loading} error={processed.error} empty={processed.data?.length === 0} emptyText="Nothing processed yet." onRetry={processed.reload} />
      <ul className="list">{(processed.data ?? []).map((p) => (
        <li key={p.id} className="card"><strong>{p.quantity} packets · {p.decision === 'dispose' ? 'disposed' : 'returned to supplier'}</strong>
          <small className="muted block">{labels.get(p.batch_id) ?? 'Batch'} · printed expiry {p.printed_expiry_date} · {new Date(p.processed_at).toLocaleDateString()}</small>
          <small className="block">{p.reason}</small></li>))}</ul>
    </>}
  </>;
}
