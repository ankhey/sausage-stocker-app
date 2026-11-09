import { useMemo, useState } from 'react';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { Field, PageHeader, State } from '../components/ui';
import { PositionSelect, posKey } from '../components/PositionSelect';
import { fetchLedger } from '../data/ledger';
import { adjustStock, listAdjustments } from '../data/ops';
import { loadPositions } from '../data/sales';
import { batchLabel } from '../domain/ledger';
import { can } from '../domain/permissions';
import { uid } from '../domain/receipt';
import { ADJUST_LABEL, AdjustReason, checkAdjustment } from '../domain/stockOps';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

export function AdjustmentsPage() {
  const shopId = useShopId();
  const { role } = useAuth();
  const online = useOnline();
  const stock = useQuery(() => loadPositions(shopId), [shopId]);
  const ledger = useQuery(fetchLedger, []);
  const recent = useQuery(listAdjustments, []);
  const [posK, setPosK] = useState('');
  const [mode, setMode] = useState<'count' | 'change'>('count');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState<AdjustReason>('physical_count');
  const [note, setNote] = useState('');
  const [key, setKey] = useState(uid());
  const [show, setShow] = useState(false); const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null);

  const positions = stock.data?.positions ?? [];
  const pos = positions.find((p) => posKey(p) === posK) ?? null;
  const labels = useMemo(() => new Map((ledger.data ?? []).map((r) => [r.batch_id, batchLabel(r)])), [ledger.data]);
  const allowed = (Object.keys(ADJUST_LABEL) as AdjustReason[]).filter((r) => (r === 'damaged' || r === 'wastage' ? can(role, 'wastage') : can(role, 'adjust')));
  const result = pos ? checkAdjustment(mode, value, reason, pos.quantity) : null;

  async function submit() {
    setShow(true); setMsg(null); setErr(null);
    if (!pos || !result || result.errors.length) return;
    setBusy(true);
    try {
      const r = await adjustStock(shopId, key, pos.batch_id, pos.location_id, reason, mode === 'change' ? result.delta : null, mode === 'count' ? Number(value) : null, note);
      setMsg(r.duplicate ? 'Already recorded; nothing was adjusted twice.' : `Recorded: ${r.previous_quantity} → ${r.new_quantity} packets. The old movements are untouched; this adds a new one.`);
      setPosK(''); setValue(''); setNote(''); setKey(uid()); setShow(false);
      stock.reload(); recent.reload();
    } catch (e) { setErr(`Not saved: ${toAppError(e).message}`); } finally { setBusy(false); }
  }

  if (allowed.length === 0) return <><PageHeader title="Adjustments & Wastage" /><p>Your role cannot adjust stock.</p></>;
  return <>
    <PageHeader title="Adjustments & Wastage" />
    {!online && <div className="banner warn-banner" role="status">You are offline. Adjustments need a connection.</div>}
    <State loading={stock.loading} error={stock.error} empty={false} emptyText="" onRetry={stock.reload} />
    {msg && <div className="banner ok-banner" role="status">{msg}</div>}
    {err && <div className="banner error-banner" role="alert">{err}</div>}
    <div className="card stack">
      <PositionSelect positions={positions} value={posK} onChange={setPosK} />
      {pos && <p className="muted">Currently recorded: <strong>{pos.quantity}</strong> packets in {pos.location_name}</p>}
      <Field label="Reason">
        <select value={reason} onChange={(e) => setReason(e.target.value as AdjustReason)}>
          {allowed.map((r) => <option key={r} value={r}>{ADJUST_LABEL[r]}</option>)}
        </select>
      </Field>
      <div className="row">
        <label className="check"><input type="radio" checked={mode === 'count'} onChange={() => setMode('count')} /> I counted</label>
        <label className="check"><input type="radio" checked={mode === 'change'} onChange={() => setMode('change')} /> Change by</label>
      </div>
      <Field label={mode === 'count' ? 'Counted packets' : 'Change (e.g. -3 or 2)'}><input inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
      {pos && result && result.delta !== null && result.errors.length === 0 && <p>Result: {pos.quantity} → <strong>{result.newQuantity}</strong> ({result.delta > 0 ? '+' : ''}{result.delta})</p>}
      {show && result?.errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
      {show && !pos && <p className="error" role="alert">Choose a batch and location.</p>}
      <Field label="Note (recommended)"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <button className="primary" onClick={submit} disabled={busy || !online}>{busy ? 'Saving…' : 'Record adjustment'}</button>
      <p className="muted">History is never edited. A correction is a new, auditable movement.</p>
    </div>
    <h2>Recent adjustments</h2>
    <State loading={recent.loading} error={recent.error} empty={recent.data?.length === 0} emptyText="No adjustments yet." onRetry={recent.reload} />
    <ul className="list">{(recent.data ?? []).map((a) => (
      <li key={a.id} className="card">
        <strong>{ADJUST_LABEL[a.reason_code as AdjustReason] ?? a.reason_code}</strong> · {a.previous_quantity} → {a.new_quantity} ({a.adjustment_quantity > 0 ? '+' : ''}{a.adjustment_quantity})
        <small className="muted block">{labels.get(a.batch_id) ?? 'Batch'} · {new Date(a.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
        {a.note && <small className="block">{a.note}</small>}
      </li>))}</ul>
  </>;
}
