import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth, useShopId } from '../auth/AuthProvider';
import { Field, PageHeader, State } from '../components/ui';
import { amendLpo, createLpo, getLpo, getShopContact, listSupplierLinks, LpoDetail, LpoFields, LpoLineInput, registerOfficial, saveLpoDraft, transitionLpo } from '../data/lpo';
import { listTeam } from '../data/ops';
import { listProducts } from '../data/products';
import { listSuppliers } from '../data/suppliers';
import {
  availableTransitions, canAmend, canEditDraft, canRecordOfficial, checkOfficialLines, LPO_STATUS_CHIP, LPO_STATUS_LABEL, LineInput, lineTotal, lpoTotals,
  officialTotalCheck, Transition, validateForSubmit, validateLines
} from '../domain/lpo';
import { isIsoDate, todayIso, uid } from '../domain/receipt';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';

const money = (n: number | null) => (n === null ? '—' : n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
interface EditLine { productId: string; quantity: string; unitPrice: string; justification: string }
interface Edit { supplierId: string; orderDate: string; expectedDelivery: string; justification: string; notes: string; otherCharges: string; chargesNote: string; lines: EditLine[] }
const blank = (): Edit => ({ supplierId: '', orderDate: todayIso(), expectedDelivery: '', justification: '', notes: '', otherCharges: '0', chargesNote: '', lines: [] });
const fromDetail = (d: LpoDetail): Edit => ({
  supplierId: d.header.supplier_id, orderDate: d.header.proposed_order_date, expectedDelivery: d.header.expected_delivery_date ?? '', justification: d.header.justification ?? '',
  notes: d.header.notes ?? '', otherCharges: String(d.header.other_charges), chargesNote: d.header.other_charges_note ?? '',
  lines: d.items.map((i) => ({ productId: i.product_id, quantity: String(i.quantity), unitPrice: i.unit_price === null ? '' : String(i.unit_price), justification: i.justification ?? '' }))
});
const toLines = (e: Edit): LineInput[] => e.lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity), unitPrice: l.unitPrice.trim() === '' ? null : Number(l.unitPrice) }));
const toFields = (e: Edit): LpoFields => ({ supplierId: e.supplierId, orderDate: e.orderDate, expectedDelivery: e.expectedDelivery || null, justification: e.justification, notes: e.notes, otherCharges: Number(e.otherCharges || 0), chargesNote: e.chargesNote });
const toInputs = (e: Edit): LpoLineInput[] => e.lines.map((l) => ({ product_id: l.productId, quantity: Number(l.quantity), unit_price: l.unitPrice.trim() === '' ? null : Number(l.unitPrice), justification: l.justification }));

function OfficialForm({ d, names, onDone }: { d: LpoDetail; names: Map<string, string>; onDone: () => void }) {
  const total = lpoTotals(d.items.map((i) => ({ productId: i.product_id, quantity: i.quantity, unitPrice: i.unit_price })), d.header.other_charges);
  const [number, setNumber] = useState(''); const [date, setDate] = useState(todayIso()); const [stated, setStated] = useState(String(total.grandTotal));
  const [ref, setRef] = useState(''); const [notes, setNotes] = useState('');
  const [lines, setLines] = useState(d.items.map((i) => ({ productId: i.product_id, quantity: String(i.quantity), unitPrice: String(i.unit_price ?? '') })));
  const [errors, setErrors] = useState<string[]>([]); const [busy, setBusy] = useState(false);
  const approved = d.items.map((i) => ({ productId: i.product_id, quantity: i.quantity }));
  const parsed = lines.filter((l) => /^\d+$/.test(l.quantity) && l.unitPrice.trim() !== '' && Number.isFinite(Number(l.unitPrice))).map((l) => ({ quantity: Number(l.quantity), unitPrice: Number(l.unitPrice) }));
  const check = officialTotalCheck(parsed, d.header.other_charges, Number(stated) || 0);
  async function save() {
    const errs = checkOfficialLines(approved, lines);
    if (!number.trim()) errs.push('Enter the official LPO number.');
    if (!isIsoDate(date)) errs.push('Enter the official LPO date.');
    if (!(Number(stated) >= 0) || stated.trim() === '') errs.push('Enter the total amount stated on the official LPO.');
    setErrors(errs);
    if (errs.length) return;
    setBusy(true);
    try { await registerOfficial(d.header.id, number.trim(), date, Number(stated), ref, notes, lines.map((l) => ({ product_id: l.productId, quantity: Number(l.quantity), unit_price: Number(l.unitPrice) }))); onDone(); }
    catch (e) { setErrors([toAppError(e).message]); } finally { setBusy(false); }
  }
  return (
    <div className="card stack no-print">
      <h2 style={{ margin: 0 }}>Record the official LPO</h2>
      <p className="muted">Approval of this proposal does not make it an official LPO. Enter the number from the official organisational document. The proposal stays as a separate record.</p>
      <div className="grid2">
        <Field label="Official LPO number"><input value={number} onChange={(e) => setNumber(e.target.value)} /></Field>
        <Field label="Official LPO date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Total amount stated on the official LPO"><input inputMode="decimal" value={stated} onChange={(e) => setStated(e.target.value)} /></Field>
        <Field label="Where the signed document is kept"><input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="e.g. file ref, folder (no upload yet)" /></Field>
      </div>
      {lines.map((l, i) => (
        <div className="pair" key={l.productId}>
          <Field label={`${names.get(l.productId) ?? 'Product'}: approved quantity ${approved[i].quantity}`}><input inputMode="numeric" value={l.quantity} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} /></Field>
          <Field label="Official unit price"><input inputMode="decimal" value={l.unitPrice} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, unitPrice: e.target.value } : x)))} /></Field>
        </div>))}
      {check.mismatch && <p className="warn-text">The stated total differs from the lines plus other charges ({money(check.computed)}) by {money(check.difference)}. This is allowed (for example tax) but is flagged on the register.</p>}
      <Field label="Notes"><input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      {errors.map((x) => <p key={x} className="error" role="alert">{x}</p>)}
      <button className="primary" onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Record official LPO'}</button>
    </div>
  );
}

export function LpoDetailPage() {
  const { id = '' } = useParams();
  const isNew = id === 'new';
  const navigate = useNavigate();
  const shopId = useShopId();
  const { role } = useAuth();
  const staff = role === 'owner' || role === 'admin';
  const detail = useQuery(() => (isNew ? Promise.resolve(null) : getLpo(id)), [id]);
  const refs = useQuery(async () => {
    const [suppliers, products, links, team] = await Promise.all([listSuppliers(), listProducts(), listSupplierLinks(), listTeam(shopId).catch(() => [])]);
    return { suppliers, products, links, team };
  }, [shopId]);
  const shop = useQuery(() => getShopContact(shopId), [shopId]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [mode, setMode] = useState<'view' | 'edit' | 'amend'>('view');
  const [reason, setReason] = useState(''); const [note, setNote] = useState('');
  const [errors, setErrors] = useState<string[]>([]); const [msg, setMsg] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [key] = useState(uid());
  const d = detail.data;

  useEffect(() => {
    if (isNew) { setEdit(blank()); setMode('edit'); return; }
    if (d && d.header.status === 'draft' && staff) { setEdit(fromDetail(d)); setMode('edit'); } else { setEdit(null); setMode('view'); }
  }, [d, isNew, staff]);

  const productMap = useMemo(() => new Map((refs.data?.products ?? []).map((p) => [p.id, p])), [refs.data]);
  const names = useMemo(() => new Map((refs.data?.products ?? []).map((p) => [p.id, p.product_name])), [refs.data]);
  const people = useMemo(() => new Map((refs.data?.team ?? []).map((t) => [t.user_id, t.display_name ?? t.email])), [refs.data]);
  const link = (supplierId: string, productId: string) => refs.data?.links.find((l) => l.supplier_id === supplierId && l.product_id === productId && l.active);
  const supplier = refs.data?.suppliers.find((s) => s.id === (edit?.supplierId || d?.header.supplier_id));
  const eligible = edit && edit.supplierId ? (refs.data?.products ?? []).filter((p) => p.active && link(edit.supplierId, p.id) && !edit.lines.some((l) => l.productId === p.id)) : [];

  const run = async (fn: () => Promise<void>) => { setBusy(true); setErrors([]); setMsg(null); try { await fn(); } catch (e) { setErrors([toAppError(e).message]); } finally { setBusy(false); } };
  const update = (p: Partial<Edit>) => setEdit((e) => (e ? { ...e, ...p } : e));
  const updLine = (pid: string, p: Partial<EditLine>) => setEdit((e) => (e ? { ...e, lines: e.lines.map((l) => (l.productId === pid ? { ...l, ...p } : l)) } : e));

  function problems(e: Edit, forSubmit: boolean): string[] {
    const out = forSubmit ? validateForSubmit(toLines(e)) : validateLines(toLines(e));
    if (!e.supplierId) out.push('Choose a supplier.');
    if (!isIsoDate(e.orderDate)) out.push('Enter the proposed order date.');
    if (e.expectedDelivery && (!isIsoDate(e.expectedDelivery) || e.expectedDelivery < e.orderDate)) out.push('The expected delivery date must be on or after the order date.');
    if (!(Number(e.otherCharges || 0) >= 0)) out.push('Other charges must be 0 or more.');
    return out;
  }
  function changeSupplier(next: string) {
    if (!edit) return;
    const missing = edit.lines.filter((l) => !link(next, l.productId)).map((l) => names.get(l.productId) ?? 'a product');
    if (next && missing.length) { setErrors([`That supplier is not linked to: ${missing.join(', ')}. Remove those lines first.`]); return; }
    if (edit.lines.length && !window.confirm("Unit prices will be reset to the new supplier's recorded costs. Continue?")) return;
    setErrors([]);
    update({ supplierId: next, lines: edit.lines.map((l) => ({ ...l, unitPrice: String(link(next, l.productId)?.purchase_cost ?? '') })) });
  }
  async function persist(e: Edit): Promise<string> {
    if (isNew) return (await createLpo(shopId, key, toFields(e), 'manual', toInputs(e))).id;
    await saveLpoDraft(id, toFields(e), toInputs(e));
    return id;
  }
  const saveDraft = () => edit && run(async () => {
    const errs = problems(edit, false); if (errs.length) { setErrors(errs); return; }
    const newId = await persist(edit);
    if (isNew) navigate(`/lpos/${newId}`, { replace: true }); else { setMsg('Draft saved.'); detail.reload(); }
  });
  const saveSubmit = () => edit && run(async () => {
    const errs = problems(edit, true); if (errs.length) { setErrors(errs); return; }
    const newId = await persist(edit);
    await transitionLpo(newId, 'pending', '');
    if (isNew) navigate(`/lpos/${newId}`, { replace: true }); else { setMsg('Submitted for verification.'); detail.reload(); }
  });
  const doTransition = (t: Transition) => run(async () => {
    if (t.needsNote && !note.trim()) { setErrors(['A note is required for this action.']); return; }
    if (t.to === 'cancelled' && !window.confirm('Cancel this proposed LPO? This is recorded and cannot be undone.')) return;
    await transitionLpo(id, t.to, note.trim()); setNote(''); setMsg(`${t.label}: done.`); detail.reload();
  });
  const doAmend = () => edit && run(async () => {
    const errs = problems(edit, true); if (!reason.trim()) errs.push('Give the reason for the amendment.');
    if (errs.length) { setErrors(errs); return; }
    const rev = await amendLpo(id, reason.trim(), toFields(edit), toInputs(edit));
    setMode('view'); setReason(''); setMsg(`Amended: revision ${rev} created. It must be verified and approved again.`); detail.reload();
  });

  const status = d?.header.status;
  const lines: LineInput[] = edit ? toLines(edit) : (d?.items ?? []).map((i) => ({ productId: i.product_id, quantity: i.quantity, unitPrice: i.unit_price }));
  const other = edit ? Number(edit.otherCharges || 0) : d?.header.other_charges ?? 0;
  const t = lpoTotals(lines, Number.isFinite(other) ? other : 0);
  const editing = mode === 'edit' || mode === 'amend';

  return <>
    <PageHeader title={isNew ? 'New proposed LPO' : d?.header.lpo_number ?? 'Proposed LPO'} actions={<>
      <Link to="/lpos">← All proposed LPOs</Link>
      {!isNew && <button onClick={() => window.print()}>Print / save as PDF</button>}
    </>} />
    <State loading={(detail.loading && !isNew) || refs.loading} error={detail.error ?? refs.error} empty={false} emptyText="" onRetry={() => { detail.reload(); refs.reload(); }} />
    {msg && <div className="banner ok-banner no-print" role="status">{msg}</div>}
    {errors.length > 0 && <div className="banner error-banner no-print" role="alert">{errors.map((x) => <div key={x}>{x}</div>)}</div>}

    {(d || isNew) && refs.data && <>
      <div className="card print-doc stack">
        <div className="row between">
          <div><strong style={{ fontSize: '1.15rem' }}>{shop.data?.name}</strong>
            <small className="muted block">{[shop.data?.address, shop.data?.phone, shop.data?.email].filter(Boolean).join(' · ') || 'Shop address and phone are not set (Settings).'}</small></div>
          <div style={{ textAlign: 'right' }}><strong>PROPOSED LPO</strong><small className="block">{d?.header.lpo_number ?? 'number assigned on save'}{d && d.header.current_revision > 1 ? ` · revision ${d.header.current_revision}` : ''}</small>
            {status && <span className={`chip ${LPO_STATUS_CHIP[status]}`}>{LPO_STATUS_LABEL[status]}</span>}</div>
        </div>
        <p className="muted"><small>Internal proposal for review. It is not an official LPO and has not been sent to the supplier.</small></p>
        <div className="grid2">
          <div><strong><small>Supplier</small></strong>
            {editing && mode === 'edit' && canEditDraft(status ?? 'draft') ? (
              <select value={edit?.supplierId ?? ''} onChange={(e) => changeSupplier(e.target.value)} aria-label="Supplier"><option value="">— choose —</option>{refs.data.suppliers.filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.supplier_name}</option>)}</select>
            ) : <p style={{ margin: 0 }}>{supplier?.supplier_name}</p>}
            <small className="muted block">{supplier && [supplier.supplier_code, supplier.contact_person, supplier.phone, supplier.email, supplier.address].filter(Boolean).join(' · ')}</small></div>
          <div>
            {editing ? <div className="pair">
              <Field label="Proposed order date"><input type="date" value={edit?.orderDate ?? ''} disabled={mode === 'amend'} onChange={(e) => update({ orderDate: e.target.value })} /></Field>
              <Field label="Expected delivery"><input type="date" value={edit?.expectedDelivery ?? ''} onChange={(e) => update({ expectedDelivery: e.target.value })} /></Field></div>
              : <p style={{ margin: 0 }}>Order date <strong>{d?.header.proposed_order_date}</strong><br />Expected delivery <strong>{d?.header.expected_delivery_date ?? 'not set'}</strong></p>}
            <small className="muted block">Prepared by {d?.header.prepared_by ? people.get(d.header.prepared_by) ?? 'a team member' : 'you'}{d ? ` · ${new Date(d.header.created_at).toLocaleDateString()}` : ''}</small>
          </div>
        </div>

        <div className="table-wrap"><table className="stack-mobile">
          <thead><tr><th>Code</th><th>Barcode</th><th>Description</th><th>Packets</th><th>Unit price</th><th>Line total</th>{editing && <th className="no-print"></th>}</tr></thead>
          <tbody>{(editing && edit ? edit.lines : (d?.items ?? []).map((i) => ({ productId: i.product_id, quantity: String(i.quantity), unitPrice: i.unit_price === null ? '' : String(i.unit_price), justification: i.justification ?? '' }))).map((l) => {
            const p = productMap.get(l.productId);
            const total = lineTotal({ productId: l.productId, quantity: Number(l.quantity), unitPrice: l.unitPrice.trim() === '' ? null : Number(l.unitPrice) });
            return (
              <tr key={l.productId}>
                <td data-label="Code">{p?.internal_code}</td><td className="hide-sm" data-label="Barcode">{p?.barcode ?? '—'}</td>
                <td className="primary" data-label="Description"><strong>{p?.product_name}</strong>{p?.packet_size && <small className="muted"> · {p.packet_size}</small>}{l.justification && <small className="muted block">{l.justification}</small>}</td>
                <td data-label="Packets">{editing ? <input inputMode="numeric" value={l.quantity} onChange={(e) => updLine(l.productId, { quantity: e.target.value })} /> : l.quantity}</td>
                <td data-label="Unit price">{editing ? <input inputMode="decimal" value={l.unitPrice} onChange={(e) => updLine(l.productId, { unitPrice: e.target.value })} /> : l.unitPrice === '' ? <span className="warn-text">not set</span> : money(Number(l.unitPrice))}</td>
                <td data-label="Line total">{money(total)}</td>
                {editing && <td className="actions no-print"><button onClick={() => setEdit((e) => (e ? { ...e, lines: e.lines.filter((x) => x.productId !== l.productId) } : e))}>Remove</button></td>}
              </tr>);
          })}</tbody>
        </table></div>

        {editing && edit && (
          <div className="no-print stack">
            <div className="row">
              <select aria-label="Add product" value="" onChange={(e) => { const pid = e.target.value; if (!pid) return; update({ lines: [...edit.lines, { productId: pid, quantity: '1', unitPrice: String(link(edit.supplierId, pid)?.purchase_cost ?? ''), justification: '' }] }); }}>
                <option value="">{edit.supplierId ? '+ Add a product this supplier provides' : 'Choose a supplier first'}</option>
                {eligible.map((p) => <option key={p.id} value={p.id}>{p.internal_code} {p.product_name}</option>)}
              </select>
            </div>
            <div className="pair"><Field label="Other charges (e.g. delivery)"><input inputMode="decimal" value={edit.otherCharges} onChange={(e) => update({ otherCharges: e.target.value })} /></Field>
              <Field label="Charges note"><input value={edit.chargesNote} disabled={mode === 'amend'} onChange={(e) => update({ chargesNote: e.target.value })} /></Field></div>
          </div>)}

        <div style={{ textAlign: 'right' }}>
          <p style={{ margin: '.2rem 0' }}>Subtotal <strong>{money(t.subtotal)}</strong></p>
          <p style={{ margin: '.2rem 0' }}>Other charges <strong>{money(t.grandTotal - t.subtotal)}</strong>{!editing && d?.header.other_charges_note ? <small className="muted"> ({d.header.other_charges_note})</small> : null}</p>
          <p style={{ margin: '.2rem 0', fontSize: '1.15rem' }}>Grand total <strong>{money(t.grandTotal)}</strong></p>
          {t.unpriced > 0 && <small className="warn-text">{t.unpriced} line(s) have no unit price, so this total is incomplete.</small>}
        </div>

        <div>
          <strong><small>Purchasing justification</small></strong>
          {editing && edit ? <textarea rows={3} value={edit.justification} onChange={(e) => update({ justification: e.target.value })} /> : <p style={{ margin: 0 }}>{d?.header.justification ?? <span className="muted">None recorded.</span>}</p>}
          {editing && edit && <Field label="Notes"><input value={edit.notes} onChange={(e) => update({ notes: e.target.value })} /></Field>}
          {!editing && d?.header.notes && <small className="muted block">Notes: {d.header.notes}</small>}
        </div>
      </div>

      {editing && edit && (
        <div className="card stack no-print">
          {mode === 'amend' && <>
            <p className="warn-text">Amending creates a new revision, keeps the old one on record, and sends the LPO back to verification and approval.</p>
            <Field label="Reason for the amendment (required)"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field></>}
          <div className="row">
            {mode === 'edit' && <><button onClick={() => void saveDraft()} disabled={busy}>Save draft</button><button className="primary" onClick={() => void saveSubmit()} disabled={busy}>Save &amp; submit for verification</button></>}
            {mode === 'amend' && <><button className="primary" onClick={() => void doAmend()} disabled={busy}>Save amendment</button><button onClick={() => { setMode('view'); setEdit(null); setErrors([]); }}>Cancel</button></>}
          </div>
        </div>)}

      {!isNew && d && staff && !editing && (
        <div className="card stack no-print">
          <h2 style={{ margin: 0 }}>Actions</h2>
          {availableTransitions(d.header.status, role).length === 0 && !canAmend(d.header.status) && <p className="muted">No actions available in this state{role && !staff ? ' for your role' : ''}.</p>}
          {availableTransitions(d.header.status, role).some((x) => x.needsNote) && <Field label="Note (required to return or cancel)"><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>}
          <div className="row">
            {availableTransitions(d.header.status, role).map((x) => <button key={x.to} className={x.tone} onClick={() => void doTransition(x)} disabled={busy}>{x.label}</button>)}
            {canAmend(d.header.status) && <button onClick={() => { setEdit(fromDetail(d)); setMode('amend'); setErrors([]); }}>Amend</button>}
          </div>
          {d.header.status === 'verified' && role !== 'owner' && <p className="muted">Only the owner can approve.</p>}
        </div>)}

      {d && d.official && (
        <div className="card stack">
          <h2 style={{ margin: 0 }}>Official LPO</h2>
          <p style={{ margin: 0 }}><strong>{d.official.official_lpo_number}</strong> dated {d.official.official_lpo_date} · stated total <strong>{money(d.official.total_amount)}</strong> <span className={`chip ${d.official.status === 'registered' ? 's-in_date' : 's-expired'}`}>{d.official.status}</span></p>
          {Math.abs(d.official.total_amount - d.official.computed_total) > 0.01 && <small className="warn-text">Stated total differs from the lines plus other charges ({money(d.official.computed_total)}).</small>}
          {d.official.document_reference && <small className="muted">Document kept at: {d.official.document_reference}</small>}
          <ul>{d.officialItems.map((i) => <li key={i.id}><small>{names.get(i.product_id)}: {i.quantity} × {money(i.unit_price)}</small></li>)}</ul>
          <small className="muted">Delivery notes (GRNs) and reconciliation against this official LPO are not built yet.</small>
        </div>)}
      {d && !d.official && staff && canRecordOfficial(d.header.status) && <OfficialForm d={d} names={names} onDone={() => { setMsg('Official LPO recorded.'); detail.reload(); }} />}

      {d && (
        <div className="no-print">
          <h2>History</h2>
          <ol className="timeline">{[...d.history].reverse().map((h) => (
            <li key={h.id} className="card">
              <strong>{h.from_status ? `${LPO_STATUS_LABEL[h.from_status as keyof typeof LPO_STATUS_LABEL] ?? h.from_status} → ` : ''}{LPO_STATUS_LABEL[h.to_status as keyof typeof LPO_STATUS_LABEL] ?? h.to_status}</strong>
              <small className="muted block">{new Date(h.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · {h.created_by ? people.get(h.created_by) ?? 'a team member' : 'system'} · revision {h.revision}</small>
              {h.note && <p style={{ margin: '.25rem 0 0' }}>{h.note}</p>}
            </li>))}</ol>
        </div>)}
    </>}
  </>;
}
