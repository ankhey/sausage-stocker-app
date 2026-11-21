import { createContext, ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AlertCounts, loadAlertCounts, loadPendingCounts } from '../data/alerts';
import type { BadgeKey } from '../nav';
import { useOnline } from './useOnline';

export interface AlertState {
  counts: Record<BadgeKey, number>;
  deliveriesToday: string[];
  /** true while the figures could not be refreshed (offline or a failed request) and may be out of date */
  stale: boolean;
  reload: () => void;
}
const empty: AlertState = {
  counts: { expiry: 0, quarantine: 0, verification: 0, pendingSales: 0, pendingReceipts: 0, deliveriesToday: 0, lpo: 0 },
  deliveriesToday: [], stale: false, reload: () => undefined
};
const Ctx = createContext<AlertState>(empty);
export const useAlerts = () => useContext(Ctx);

const MIN_GAP_MS = 15_000;

/** Loads the menu badges: server counters (refreshed on navigation, focus and every minute) plus the on-device outbox. */
export function AlertsProvider({ children }: { children: ReactNode }) {
  const online = useOnline();
  const { pathname } = useLocation();
  const [server, setServer] = useState<AlertCounts>({ expiry: 0, quarantine: 0, verification: 0, deliveriesToday: [], lpo: 0 });
  const [pending, setPending] = useState({ receipts: 0, sales: 0 });
  const [stale, setStale] = useState(false);
  const last = useRef(0);

  const refreshServer = useCallback((force = false) => {
    if (!navigator.onLine) { setStale(true); return; }
    if (!force && Date.now() - last.current < MIN_GAP_MS) return;
    last.current = Date.now();
    loadAlertCounts().then((c) => { setServer(c); setStale(false); }).catch(() => setStale(true));
  }, []);
  const refreshPending = useCallback(() => { loadPendingCounts().then(setPending).catch(() => undefined); }, []);

  useEffect(() => { refreshServer(); }, [pathname, online, refreshServer]);
  useEffect(() => {
    refreshPending();
    const onOutbox = () => refreshPending();
    const onFocus = () => refreshServer();
    const timer = window.setInterval(() => refreshServer(true), 60_000);
    window.addEventListener('outbox-changed', onOutbox);
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('outbox-changed', onOutbox); window.removeEventListener('focus', onFocus); };
  }, [refreshPending, refreshServer]);

  const value: AlertState = {
    counts: {
      expiry: server.expiry, quarantine: server.quarantine, verification: server.verification,
      pendingSales: pending.sales, pendingReceipts: pending.receipts, deliveriesToday: server.deliveriesToday.length, lpo: server.lpo
    },
    deliveriesToday: server.deliveriesToday, stale: stale || !online,
    reload: () => { refreshServer(true); refreshPending(); }
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
