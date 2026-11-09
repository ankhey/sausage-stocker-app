import type { MemberRole } from '../types/db';

export type Action =
  | 'sell' | 'receive' | 'transfer' | 'transfer_status_change' | 'customer_return' | 'supplier_return'
  | 'wastage' | 'adjust' | 'expiry_process' | 'override_batch' | 'manage_catalog' | 'manage_team';

/** Mirrors the database function has_permission(). The database is the real gatekeeper; this only hides buttons. */
export function can(role: MemberRole | null, action: Action): boolean {
  if (!role) return false;
  if (role === 'owner') return true;
  if (role === 'admin') return action !== 'manage_team';
  if (role === 'inventory_operator') return ['sell', 'receive', 'transfer', 'customer_return', 'supplier_return', 'wastage'].includes(action);
  if (role === 'sales_operator') return ['sell', 'customer_return'].includes(action);
  return false;
}

export const ROLE_LABEL: Record<MemberRole, string> = {
  owner: 'Owner', admin: 'Admin', inventory_operator: 'Inventory operator', sales_operator: 'Sales operator', staff: 'Staff'
};
