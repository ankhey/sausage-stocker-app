import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { can } from '../domain/permissions';

export function QuickAdd() {
  const [open, setOpen] = useState(false);
  const { role } = useAuth();
  const { pathname } = useLocation();
  if (['/receive', '/sales'].includes(pathname)) return null;
  const items: [string, string, boolean][] = [
    ['/sales', 'Record sales', can(role, 'sell')],
    ['/receive', 'Receive stock', can(role, 'receive')],
    ['/transfers', 'Transfer stock', can(role, 'transfer')],
    ['/returns', 'Process returns', can(role, 'customer_return')],
    ['/adjustments', 'Record wastage', can(role, 'wastage')]
  ];
  return (
    <div className="fab-wrap">
      {open && (
        <div className="fab-menu" onClick={() => setOpen(false)}>
          {items.filter((i) => i[2]).map(([to, label]) => <Link key={to} to={to}>{label}</Link>)}
        </div>
      )}
      <button className="fab primary" aria-label="Quick actions" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '×' : '+'}</button>
    </div>
  );
}
