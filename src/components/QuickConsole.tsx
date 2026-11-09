import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { useAlerts } from '../hooks/useAlerts';
import { useOnline } from '../hooks/useOnline';
import { visibleQuickActions } from '../nav';
import { Icon } from './Icon';

/** Floating console for the five everyday operations. Each entry opens the existing page that performs it. */
export function QuickConsole() {
  const [open, setOpen] = useState(false);
  const { role } = useAuth();
  const { counts } = useAlerts();
  const online = useOnline();
  const { pathname } = useLocation();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);

  const actions = visibleQuickActions(role);
  if (actions.length === 0 || pathname === '/receive' || pathname === '/sales') return null;   // those pages have their own action bar
  const pending = counts.pendingSales + counts.pendingReceipts;

  return (
    <div className="console-wrap">
      {open && <div className="console-scrim" onClick={() => setOpen(false)} />}
      {open && (
        <div className="console" role="dialog" aria-label="Quick actions">
          <div className="console-head"><strong>Quick actions</strong><button className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}><Icon name="close" /></button></div>
          {actions.map((a) => (
            <Link key={a.to} to={a.to} className="console-item">
              <span className="console-icon"><Icon name={a.icon} /></span>
              <span><strong>{a.label}</strong><small className="muted block">{a.hint}</small></span>
            </Link>
          ))}
          <div className="console-foot muted">
            {online ? 'Online' : 'Offline: only sales can be recorded without a connection'}
            {pending > 0 && ` · ${pending} waiting to synchronize`}
          </div>
        </div>
      )}
      <button className="fab primary" aria-label="Quick actions" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'close' : 'plus'} size={26} />
      </button>
    </div>
  );
}
