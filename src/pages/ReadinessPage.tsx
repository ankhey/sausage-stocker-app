import { PageHeader, State } from '../components/ui';
import { loadReadinessStats } from '../data/analytics';
import { assessReadiness, ConfidenceCap, ReadinessStatus } from '../domain/readiness';
import { useQuery } from '../hooks/useQuery';

const CHIP: Record<ReadinessStatus, string> = { verified: 's-in_date', incomplete: 's-expiring_soon', missing: 's-expired', unreliable: 's-on_hold' };
const LABEL: Record<ReadinessStatus, string> = { verified: 'Available and verified', incomplete: 'Available but incomplete', missing: 'Missing', unreliable: 'Unreliable or inconsistent' };
const CAP: Record<ConfidenceCap, string> = { none: 'No forecast possible', low: 'Low confidence only', medium: 'Up to medium confidence', high: 'High confidence allowed' };

export function ReadinessPage() {
  const q = useQuery(loadReadinessStats, []);
  const r = q.data ? assessReadiness(q.data) : null;
  return <>
    <PageHeader title="Data Readiness" actions={<button onClick={q.reload}>Refresh</button>} />
    <State loading={q.loading} error={q.error} empty={false} emptyText="" onRetry={q.reload} />
    {r && <>
      <div className="card">
        <p><strong>{CAP[r.forecastCap]}</strong></p>
        <p className="muted">{r.summary}</p>
        <p className="muted">Forecasts and purchasing advice are never shown with more confidence than this assessment allows. A new product with little history still gets a transparent baseline, labelled low confidence.</p>
      </div>
      <div className="table-wrap">
        <table className="stack-mobile">
          <thead><tr><th>Information</th><th>Status</th><th>What we found</th><th>Why it matters</th></tr></thead>
          <tbody>{r.items.map((i) => (
            <tr key={i.id}>
              <td className="primary" data-label="Information"><strong>{i.label}</strong></td>
              <td data-label="Status"><span className={`chip ${CHIP[i.status]}`}>{LABEL[i.status]}</span></td>
              <td data-label="Found">{i.detail}</td>
              <td className="hide-sm" data-label="Impact">{i.impact}</td>
            </tr>))}</tbody>
        </table>
      </div>
    </>}
  </>;
}
