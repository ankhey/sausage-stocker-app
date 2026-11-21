import { Link } from 'react-router-dom';
import { PageHeader, State } from '../components/ui';
import { listLpos, listOfficialLpos } from '../data/lpo';
import { listSuppliers } from '../data/suppliers';
import { useQuery } from '../hooks/useQuery';

const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });

export function OfficialLposPage() {
  const q = useQuery(listOfficialLpos, []);
  const props = useQuery(listLpos, []);
  const sups = useQuery(listSuppliers, []);
  const supplier = (id: string) => sups.data?.find((s) => s.id === id)?.supplier_name ?? 'Supplier';
  const proposed = (id: string) => props.data?.find((p) => p.id === id);
  return <>
    <PageHeader title="Official LPO Register" actions={<button onClick={q.reload}>Refresh</button>} />
    <div className="banner">Official organisational LPOs recorded against an approved proposal. The proposal stays a separate record. Delivery notes (GRNs) and reconciliation against these LPOs are not built yet.</div>
    <State loading={q.loading} error={q.error} empty={q.data?.length === 0} emptyText="No official LPOs recorded. Approve a proposed LPO, then record the official LPO number on its page." onRetry={q.reload} />
    <div className="table-wrap">
      {(q.data?.length ?? 0) > 0 && (
        <table className="stack-mobile">
          <thead><tr><th>Official LPO</th><th>Date</th><th>Supplier</th><th>Proposal</th><th>Stated total</th><th>Status</th></tr></thead>
          <tbody>{q.data!.map((o) => (
            <tr key={o.id} className={o.status === 'cancelled' ? 'inactive' : ''}>
              <td className="primary" data-label="Official LPO"><strong>{o.official_lpo_number}</strong>{o.document_reference && <small className="muted block">{o.document_reference}</small>}</td>
              <td data-label="Date">{o.official_lpo_date}</td><td data-label="Supplier">{supplier(o.supplier_id)}</td>
              <td data-label="Proposal"><Link to={`/lpos/${o.proposed_lpo_id}`}>{proposed(o.proposed_lpo_id)?.lpo_number ?? 'View'}</Link>{o.proposed_revision > 1 && <small className="muted"> rev {o.proposed_revision}</small>}</td>
              <td data-label="Total">{money(o.total_amount)}{Math.abs(o.total_amount - o.computed_total) > 0.01 && <small className="warn-text block">differs from lines: {money(o.computed_total)}</small>}</td>
              <td data-label="Status"><span className={`chip ${o.status === 'registered' ? 's-in_date' : 's-expired'}`}>{o.status}</span></td>
            </tr>))}</tbody>
        </table>
      )}
    </div>
  </>;
}
