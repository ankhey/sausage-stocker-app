import { useEffect, useState } from 'react';
import { listPending, listPendingSales } from '../lib/idb';

/** Number of receipts stored only on this device (not yet confirmed by the database). */
export function usePendingCount(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      Promise.all([listPending(), listPendingSales()])
        .then(([r, s]) => alive && setN(r.length + s.filter((x) => x.status !== 'synced').length))
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener('outbox-changed', refresh);
    return () => { alive = false; window.removeEventListener('outbox-changed', refresh); };
  }, []);
  return n;
}
