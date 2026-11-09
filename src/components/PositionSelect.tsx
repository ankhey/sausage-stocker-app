import { useMemo, useState } from 'react';
import type { Position } from '../domain/sales';

export const posKey = (p: Pick<Position, 'batch_id' | 'location_id'>) => `${p.batch_id}|${p.location_id}`;
export const posLabel = (p: Position & { product_name?: string; product_code?: string }) =>
  `${p.product_code ?? ''} ${p.product_name ?? ''} · batch ${p.supplier_batch_number ?? '(no number)'} · ${p.location_name} · ${p.quantity} pk · exp ${p.effective_expiry}`.trim();

/** Pick one batch-in-a-location. A search box narrows the list so it stays usable with many batches. */
export function PositionSelect({ positions, value, onChange, label = 'Batch and location' }: {
  positions: (Position & { product_name?: string; product_code?: string })[]; value: string; onChange: (key: string) => void; label?: string;
}) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = s ? positions.filter((p) => posLabel(p).toLowerCase().includes(s)) : positions;
    const chosen = positions.find((p) => posKey(p) === value);
    return chosen && !list.includes(chosen) ? [chosen, ...list] : list;
  }, [positions, q, value]);
  return (
    <div className="field">
      <span>{label}</span>
      <input type="search" placeholder="Filter by product, code or batch" aria-label="Filter batches" value={q} onChange={(e) => setQ(e.target.value)} />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <option value="">— choose —</option>
        {shown.slice(0, 200).map((p) => <option key={posKey(p)} value={posKey(p)}>{posLabel(p)}</option>)}
      </select>
      {shown.length > 200 && <small className="muted">Showing 200 of {shown.length}. Type to narrow.</small>}
    </div>
  );
}
