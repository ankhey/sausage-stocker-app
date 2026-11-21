import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { listLpos } from '../data/lpo';
import { LPO_STATUS_CHIP, LPO_STATUS_LABEL, LpoStatus } from '../domain/lpo';
import { useQuery } from '../hooks/useQuery';

const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });

export function ProposedLposPage() {
  const { role } = useAuth();
  const q = useQuery(listLpos, []);
  const [status, setStatus] = useState('');
  const rows = useMemo(() => (q.data ?? []).filter((r) => !status || r.status === status), [q.data, status]);
  const canWrite = role === 'owner' || role === 'admin';
  return <>
    <PageHeader title="Proposed LPOs" actions={<>
      <button onClick={q.reload}>Refresh</button>
      {canWrite && <Link className="quick-links" to="/lpos/new"><button className="primary">+ New proposed LPO</button></Link>}
    </>} />
    <div className="banner">A proposed LPO is an internal draft for review and approval. It is not an official LPO and nothing is sent to a supplier. Create one from the <Link to="/planner">Order Planner</Link> or by hand.</div>
    <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All statuses</option>{(Object.keys(LPO_STATUS_LABEL) as LpoStatus[]).map((s) => <option key={s} value={s}>{LPO_STATUS_LABEL[s]}</option>)}</select>
    <State loading={q.loading} error={q.error} empty={rows.length === 0} emptyText={q.data?.length ? 'No proposed LPOs with that status.' : 'No proposed LPOs yet.'} onRetry={q.reload} />
    <div className="table-wrap">
      {rows.length > 0 && (
        <table className="stack-mobile">
          <thead><tr><th>Number</th><th>Supplier</th><th>Order date</th><th>Delivery</th><th>Lines</th><th>Packets</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td className="primary" data-label="Number"><Link to={`/lpos/${r.id}`}><strong>{r.lpo_number}</strong></Link>{r.current_revision > 1 && <small className="muted"> · revision {r.current_revision}</small>}</td>
              <td data-label="Supplier">{r.supplier_name}</td><td className="hide-sm" data-label="Order date">{r.proposed_order_date}</td>
              <td className="hide-sm" data-label="Delivery">{r.expected_delivery_date ?? '—'}</td><td className="hide-sm" data-label="Lines">{r.line_count}</td>
              <td data-label="Packets">{r.packets}</td>
              <td data-label="Total">{money(r.grand_total)}{r.unpriced_lines > 0 && <small className="warn-text block">{r.unpriced_lines} line(s) unpriced</small>}</td>
              <td data-label="Status"><span className={`chip ${LPO_STATUS_CHIP[r.status]}`}>{LPO_STATUS_LABEL[r.status]}</span></td>
            </tr>))}</tbody>
        </table>
      )}
    </div>
  </>;
}
