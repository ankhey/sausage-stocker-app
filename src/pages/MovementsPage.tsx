import { useMemo, useState } from 'react';
import { PageHeader, State } from '../components/ui';
import { fetchMovements, MovementFilters } from '../data/ops';
import { listProducts } from '../data/products';
import { listSuppliers } from '../data/suppliers';
import { MOVEMENT_LABEL } from '../domain/history';
import { useQuery } from '../hooks/useQuery';

const empty: MovementFilters = { productId: '', supplierId: '', batch: '', type: '', user: '' };
const localDate = (iso: string) => new Date(iso).toLocaleDateString('en-CA');   // YYYY-MM-DD in the device's time zone

export function MovementsPage() {
  const [f, setF] = useState<MovementFilters>(empty);
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [open, setOpen] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 760px)').matches);
  const q = useQuery(() => fetchMovements(f), [f]);
  const suppliers = useQuery(listSuppliers, []);
  const products = useQuery(listProducts, []);
  const rows = useMemo(() => (q.data ?? []).filter((r) => (!from || localDate(r.created_at) >= from) && (!to || localDate(r.created_at) <= to)), [q.data, from, to]);
  const set = (k: keyof MovementFilters, v: string) => setF((p) => ({ ...p, [k]: v }));
  const active = Object.values(f).filter(Boolean).length + (from ? 1 : 0) + (to ? 1 : 0);

  return <>
    <PageHeader title="Stock Movements" actions={<button onClick={q.reload}>Refresh</button>} />
    <div className="search-row">
      <input type="search" placeholder="Batch number…" aria-label="Batch number" value={f.batch} onChange={(e) => set('batch', e.target.value)} />
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Filters{active ? ` (${active})` : ''}</button>
    </div>
    {open && <div className="filters wide">
      <select aria-label="Product" value={f.productId} onChange={(e) => set('productId', e.target.value)}><option value="">All products</option>{(products.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.internal_code} {p.product_name}</option>)}</select>
      <select aria-label="Supplier" value={f.supplierId} onChange={(e) => set('supplierId', e.target.value)}><option value="">All suppliers</option>{(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.supplier_name}</option>)}</select>
      <select aria-label="Movement type" value={f.type} onChange={(e) => set('type', e.target.value)}><option value="">All movement types</option>{Object.entries(MOVEMENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      <input aria-label="User" placeholder="User name" value={f.user} onChange={(e) => set('user', e.target.value)} />
      <label className="field"><span>From</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label className="field"><span>To</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      <button onClick={() => { setF(empty); setFrom(''); setTo(''); }}>Clear filters</button>
    </div>}
    <State loading={q.loading} error={q.error} empty={rows.length === 0} emptyText="No movements match." onRetry={q.reload} />
    {(q.data?.length ?? 0) >= 1000 && <p className="warn-text">Showing the 1,000 most recent movements. Narrow with filters.</p>}
    <p className="muted">History is read-only. Corrections appear as new movements. Balances are per batch and storage location.</p>
    <div className="table-wrap">
      {rows.length > 0 && (
        <table className="stack-mobile">
          <thead><tr><th>Date & time</th><th>Product</th><th>Batch</th><th>Type</th><th>Change</th><th>Before</th><th>After</th><th>Location</th><th>Reference</th><th>User</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.movement_id}>
              <td data-label="When">{new Date(r.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td>
              <td className="primary" data-label="Product"><strong>{r.product_name}</strong><small className="muted block">{r.product_code}</small></td>
              <td data-label="Batch">{r.supplier_batch_number ?? '—'}</td>
              <td data-label="Type">{MOVEMENT_LABEL[r.movement_type as keyof typeof MOVEMENT_LABEL] ?? r.movement_type}</td>
              <td data-label="Change"><strong className={r.quantity_change > 0 ? 'delta-up' : 'delta-down'}>{r.quantity_change > 0 ? '+' : ''}{r.quantity_change}</strong></td>
              <td className="hide-sm" data-label="Before">{r.previous_quantity}</td>
              <td data-label="After">{r.resulting_quantity}</td>
              <td className="hide-sm" data-label="Location">{r.location_name}</td>
              <td className="hide-sm" data-label="Reference">{r.reference ?? ''}{r.reason ? <small className="muted block">{r.reason}</small> : null}</td>
              <td className="hide-sm" data-label="User">{r.created_by_name ?? '—'}</td>
            </tr>))}</tbody>
        </table>
      )}
    </div>
  </>;
}
