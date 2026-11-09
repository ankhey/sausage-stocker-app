import { useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { ROLE_LABEL } from '../domain/permissions';
import { useAlerts } from '../hooks/useAlerts';
import { BADGE_HINT, BADGE_TONE, locate, visibleGroups } from '../nav';
import { Icon } from './Icon';

const KEY = 'stocker.nav.groups';
const read = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } };

export function Sidebar({ collapsed, open, shopName, onClose, onToggleCollapsed }: {
  collapsed: boolean; open: boolean; shopName: string; onClose: () => void; onToggleCollapsed: () => void;
}) {
  const { role, session, signOut } = useAuth();
  const { counts } = useAlerts();
  const { pathname } = useLocation();
  const [closed, setClosed] = useState<Record<string, boolean>>(read);
  const activeGroup = locate(pathname)?.group.id;

  const toggle = (id: string) => setClosed((c) => {
    const next = { ...c, [id]: !c[id] };
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: keep in memory only */ }
    return next;
  });

  return (
    <aside className={open ? 'sidebar open' : 'sidebar'} aria-label="Main">
      <div className="side-brand">
        <span className="brand-mark" aria-hidden="true">S</span>
        <span className="side-text"><strong>Stocker</strong><small>{shopName}</small></span>
        <button className="icon-btn side-close" aria-label="Close menu" onClick={onClose}><Icon name="close" /></button>
      </div>

      <nav className="side-scroll">
        {visibleGroups(role).map((g) => {
          const expanded = !closed[g.id] || g.id === activeGroup;
          return (
            <div className="nav-group" key={g.id}>
              {g.id !== 'overview' && (
                <button className="nav-group-btn" aria-expanded={expanded} onClick={() => toggle(g.id)}>
                  <span>{g.label}</span><Icon name="chevron" size={16} />
                </button>
              )}
              <div className={expanded ? 'nav-items' : 'nav-items is-hidden'}>
                {g.items.map((item) => (
                  <NavLink key={item.to} to={item.to} end={item.to === '/'} onClick={onClose}
                    title={collapsed ? item.label : undefined}
                    className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}>
                    <Icon name={item.icon} />
                    <span className="nav-label">{item.label}</span>
                    {(item.badges ?? []).filter((b) => counts[b] > 0).map((b) => (
                      <span key={b} className={`nav-badge tone-${BADGE_TONE[b]}`} title={`${counts[b]} ${BADGE_HINT[b]}`}>
                        {counts[b] > 99 ? '99+' : counts[b]}<span className="sr-only"> {BADGE_HINT[b]}</span>
                      </span>
                    ))}
                  </NavLink>
                ))}
              </div>
            </div>
          );
        })}
      </nav>

      <div className="side-foot">
        <div className="side-user side-text">
          <strong>{session?.user.email ?? ''}</strong><small>{role ? ROLE_LABEL[role] : ''}</small>
        </div>
        <button className="side-btn" onClick={() => void signOut()} title="Sign out"><Icon name="logout" /><span className="nav-label">Sign out</span></button>
        <button className="side-btn only-wide" onClick={onToggleCollapsed} aria-pressed={collapsed} title={collapsed ? 'Expand menu' : 'Collapse menu'}>
          <Icon name="sidebar" /><span className="nav-label">{collapsed ? 'Expand menu' : 'Collapse menu'}</span>
        </button>
      </div>
    </aside>
  );
}
