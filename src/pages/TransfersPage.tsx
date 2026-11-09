import { useMemo, useState } from 'react';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { Field, PageHeader, State } from '../components/ui';
import { PositionSelect, posKey } from '../components/PositionSelect';
import { fetchLedger } from '../data/ledger';
import { listLocations, listStorageHistory, transferStock, verifyBatchHandling } from '../data/ops';
import { loadPositions } from '../data/sales';
import { batchLabel } from '../domain/ledger';
import { can } from '../domain/permissions';
import { uid } from '../domain/receipt';
import { checkTransferLine, classifyMove } from '../domain/stockOps';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

interface Line { id: string; positionKey: string; toLocationId: string; qty: string; approvedUseBy: string; approvedSource: string }
const newLine = (): Line => ({ id: uid(), positionKey: '', toLocationId: '', qty: '', approvedUseBy: '', approvedSource: '' });
const EVENT_LABEL: Record<string, string> = {
  customer_return: 'Customer return', chilled_to_frozen: 'Chilled → frozen', frozen_to_chilled: 'Frozen → chilled (thawed)',
  quarantine: 'Moved to quarantine', release: 'Released from quarantine', relocation: 'Moved between locations'
};

function VerifyPanel({ batchId, label, onDone }: { batchId: string; label: string; onDone: () => void }) {
  const [date, setDate] = useState(''); const [source, setSource] = useState(''); const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  async function go() {
    if (!source.trim()) { setErr('Name the source of the approved handling rule (for example the manufacturer guidance).'); return; }
    setBusy(true); setErr(null);
    try { await verifyBatchHandling(batchId, date || null, source, note); onDone(); } catch (e) { setErr(toAppError(e).message); } finally { setBusy(false); }
  }
  return (
    <div className="card stack">
      <strong>{label}</strong>
      <p className="muted">Flagged because it was moved to chilled without an approved handling rule. It cannot be sold until verified.</p>
      <div className="grid2">
        <Field label="Approved use-by date (optional)"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Source of the rule (required)"><input value={source} onChange={(e) => setSource(e.target.value)} placeholder="e.g. manufacturer guidance, supplier letter" /></Field>
      </div>
      <Field label="Note"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      {err && <p className="error" role="alert">{err}</p>}
      <button className="primary" onClick={go} disabled={busy}>{busy ? 'Saving…' : 'Mark verified'}</button>
    </div>
  );
}

export function TransfersPage() {
  const shopId = useShopId();
  const { role } = useAuth();
  const online = useOnline();
  const canTransfer = can(role, 'transfer');
  const canStatus = can(role, 'transfer_status_change');
  const stock = useQuery(() => loadPositions(shopId), [shopId]);
  const locs = useQuery(listLocations, []);
  const ledger = useQuery(fetchLedger, []);
  const history = useQuery(listStorageHistory, []);
  const [lines, setLines] = useState<Line[]>([newLine()]);
  const [reason, setReason] = useState(''); const [notes, setNotes] = useState('');
  const [key, setKey] = useState(uid());
  const [show, setShow] = useState(false); const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null);

  const positions = stock.data?.positions ?? [];
  const labels = useMemo(() => new Map((ledger.data ?? []).map((r) => [r.batch_id, batchLabel(r)])), [ledger.data]);
  const upd = (id: string, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...p } : l)));

  const evaluated = lines.map((l) => {
    const pos = positions.find((p) => posKey(p) === l.positionKey) ?? null;
    const from = pos ? locs.data?.find((x) => x.id === pos.location_id) ?? null : null;
    const to = locs.data?.find((x) => x.id === l.toLocationId) ?? null;
    const errors = checkTransferLine(l, { available: pos?.quantity ?? null, from, to, canStatusChange: canStatus });
    return { pos, from, to, errors, cls: from && to && from.id !== to.id ? classifyMove(from, to) : null };
  });

  async function submit() {
    setShow(true); setMsg(null); setErr(null);
    if (!reason.trim()) { setErr('A reason is required for every transfer.'); return; }
    if (evaluated.some((e) => e.errors.length)) return;
    setBusy(true);
    try {
      const r = await transferStock(shopId, key, reason.trim(), notes, lines.map((l, i) => ({
        batch_id: evaluated[i].pos!.batch_id, from_location_id: evaluated[i].pos!.location_id, to_location_id: l.toLocationId,
        quantity: Number(l.qty), ...(l.approvedUseBy ? { approved_use_by: l.approvedUseBy, approved_source: l.approvedSource.trim() } : {})
      })));
      setMsg(r.duplicate ? 'This transfer had already been recorded; nothing was moved twice.' : 'Transfer recorded. Every move is in the stock movement history.');
      setLines([newLine()]); setReason(''); setNotes(''); setKey(uid()); setShow(false);
      stock.reload(); ledger.reload(); history.reload();
    } catch (e) { setErr(`Not saved: ${toAppError(e).message}`); } finally { setBusy(false); }
  }

  const needing = (ledger.data ?? []).filter((r) => r.needs_verification && r.quantity_remaining > 0);
  return <>
    <PageHeader title="Stock Transfers" />
    {!online && <div className="banner warn-banner" role="status">You are offline. Transfers need a connection so the database can check and record them.</div>}
    <State loading={stock.loading || locs.loading} error={stock.error ?? locs.error} empty={false} emptyText="" onRetry={() => { stock.reload(); locs.reload(); }} />
    {msg && <div className="banner ok-banner" role="status">{msg}</div>}
    {err && <div className="banner error-banner" role="alert">{err}</div>}

    {needing.length > 0 && <>
      <h2>Needs verification</h2>
      {needing.map((r) => canStatus
        ? <VerifyPanel key={r.batch_id} batchId={r.batch_id} label={batchLabel(r)} onDone={() => { ledger.reload(); stock.reload(); }} />
        : <div key={r.batch_id} className="banner warn-banner">{batchLabel(r)}: waiting for an owner or admin to verify the handling rule.</div>)}
    </>}

    {!canTransfer ? <p>Your role cannot transfer stock.</p> : <>
      {lines.map((l, i) => {
        const e = evaluated[i];
        return (
          <div className="card stack batch-row" key={l.id}>
            <div className="row between"><strong>Move {i + 1}</strong><button onClick={() => setLines(lines.filter((x) => x.id !== l.id))} disabled={lines.length === 1}>Remove</button></div>
            <PositionSelect positions={positions} value={l.positionKey} onChange={(k) => upd(l.id, { positionKey: k })} label="Move from (batch and current location)" />
            <div className="pair">
              <Field label="Destination">
                <select value={l.toLocationId} onChange={(e2) => upd(l.id, { toLocationId: e2.target.value })}>
                  <option value="">— choose —</option>
                  {(locs.data ?? []).filter((x) => x.id !== e.pos?.location_id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </Field>
              <Field label="Packets"><input inputMode="numeric" value={l.qty} onChange={(e2) => upd(l.id, { qty: e2.target.value })} /></Field>
            </div>
            {e.cls && <p className={e.cls.thaw || e.cls.statusChange ? 'warn-text' : 'muted'}>{e.cls.message}</p>}
            {e.cls && (e.cls.thaw || e.cls.freeze) && (
              <div className="pair">
                <Field label={e.cls.thaw ? 'Approved use-by (if known)' : 'Approved frozen life until (optional)'}><input type="date" value={l.approvedUseBy} onChange={(e2) => upd(l.id, { approvedUseBy: e2.target.value })} /></Field>
                <Field label="Source of that rule"><input value={l.approvedSource} onChange={(e2) => upd(l.id, { approvedSource: e2.target.value })} placeholder="e.g. manufacturer guidance" /></Field>
              </div>)}
            {show && e.errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
          </div>
        );
      })}
      <div className="card stack">
        <Field label="Reason (required)"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <Field label="Notes"><input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      </div>
      <div className="sticky-actions">
        <div className="row between">
          <button onClick={() => setLines([...lines, newLine()])}>+ Move</button>
          <button className="primary" onClick={submit} disabled={busy || !online}>{busy ? 'Saving…' : 'Record transfer'}</button>
        </div>
      </div>
    </>}

    <h2>Recent storage history</h2>
    <State loading={history.loading} error={history.error} empty={history.data?.length === 0} emptyText="No transfers yet." onRetry={history.reload} />
    <ul className="list">{(history.data ?? []).map((h) => (
      <li key={h.id} className="card">
        <strong>{EVENT_LABEL[h.event] ?? h.event}</strong> · {h.quantity} packets
        <small className="muted block">{labels.get(h.batch_id) ?? 'Batch'} · {new Date(h.occurred_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
        <small className="block">Original printed expiry {h.original_printed_expiry} (unchanged){h.approved_use_by ? ` · approved date ${h.approved_use_by} (${h.approved_source})` : ''}</small>
        {h.requires_verification && <small className="warn-text block">Flagged for manual verification</small>}
        {h.note && <small className="muted block">{h.note}</small>}
      </li>))}</ul>
  </>;
}
