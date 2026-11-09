import { useEffect, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useShopId } from '../auth/AuthProvider';
import { AlertsProvider, useAlerts } from '../hooks/useAlerts';
import { useOnline } from '../hooks/useOnline';
import { useQuery } from '../hooks/useQuery';
import { supabase } from '../lib/supabase';
import { locate } from '../nav';
import { Icon } from './Icon';
import { QuickConsole } from './QuickConsole';
import { Sidebar } from './Sidebar';

const KEY = 'stocker.nav.collapsed';
const initialCollapsed = () => {
  try { const s = localStorage.getItem(KEY); if (s !== null) return s === '1'; } catch { /* ignore */ }
  return window.innerWidth < 1024;               // tablets start with the compact icon rail
};

/** Connection and synchronization status, from real state: browser connectivity and the on-device outbox. */
function SyncChip() {
  const online = useOnline();
  const { counts } = useAlerts();
  const pending = counts.pendingSales + counts.pendingReceipts;
  if (pending > 0) {
    return <Link className="pill warn" to={counts.pendingSales > 0 ? '/sales' : '/receive'} role="status">{pending} pending sync</Link>;
  }
  return <span className={online ? 'pill ok' : 'pill warn'} role="status">{online ? 'Online' : 'Offline'}</span>;
}

function Shell() {
  const shopId = useShopId();
  const online = useOnline();
  const { pathname } = useLocation();
  const { counts } = useAlerts();
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [drawer, setDrawer] = useState(false);
  const shop = useQuery(async () => {
    const { data } = await supabase.from('shops').select('name').eq('id', shopId).maybeSingle();
    return (data as { name: string } | null)?.name ?? 'My shop';
  }, [shopId]);

  useEffect(() => setDrawer(false), [pathname]);
  useEffect(() => {
    if (!drawer) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawer]);

  const toggleCollapsed = () => setCollapsed((c) => {
    try { localStorage.setItem(KEY, c ? '0' : '1'); } catch { /* ignore */ }
    return !c;
  });
  const here = locate(pathname);
  const pending = counts.pendingSales + counts.pendingReceipts;

  return (
    <div className={collapsed ? 'app is-collapsed' : 'app'}>
      <Sidebar collapsed={collapsed} open={drawer} shopName={shop.data ?? ''} onClose={() => setDrawer(false)} onToggleCollapsed={toggleCollapsed} />
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <div className="main">
        <header className="topbar">
          <button className="icon-btn only-narrow" aria-label="Open menu" aria-expanded={drawer} onClick={() => setDrawer(true)}><Icon name="menu" /></button>
          <div className="crumb">
            {here && <small className="muted only-wide">{here.group.label} › </small>}<strong>{here?.item.label ?? 'Stocker'}</strong>
          </div>
          <SyncChip />
        </header>
        <main className="content">
          {!online && (
            <div className="banner warn-banner" role="status">
              You are offline. Pages already loaded still open, and sales can be saved on this device. Anything else is not confirmed until the connection returns.
            </div>
          )}
          {pending > 0 && (
            <div className="banner warn-banner" role="status">
              {pending} item(s) saved on this device only and NOT yet confirmed by the database.{' '}
              {counts.pendingSales > 0 && <Link to="/sales">Review sales</Link>}{counts.pendingSales > 0 && counts.pendingReceipts > 0 && ' · '}
              {counts.pendingReceipts > 0 && <Link to="/receive">Review deliveries</Link>}
            </div>
          )}
          <Outlet />
        </main>
      </div>
      <QuickConsole />
    </div>
  );
}

export function Layout() {
  return <AlertsProvider><Shell /></AlertsProvider>;
}
