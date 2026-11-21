import { can, Action } from './domain/permissions';
import type { MemberRole } from './types/db';

/** Single source of truth for the sidebar, the topbar title and the quick-action console. Pure data: no React. */
export type IconName =
  | 'home' | 'cart' | 'receive' | 'transfer' | 'undo' | 'sliders' | 'list' | 'clock' | 'activity' | 'tag' | 'truck'
  | 'calendar' | 'gear' | 'chart' | 'check' | 'plus' | 'chevron' | 'menu' | 'close' | 'sidebar' | 'logout';

/** Live counters shown next to menu items. Every one is computed from real records (see hooks/useAlerts). */
export type BadgeKey = 'expiry' | 'quarantine' | 'verification' | 'pendingSales' | 'pendingReceipts' | 'deliveriesToday' | 'lpo';
export const BADGE_TONE: Record<BadgeKey, 'alert' | 'warn' | 'info'> = {
  expiry: 'alert', quarantine: 'warn', verification: 'warn', pendingSales: 'warn', pendingReceipts: 'warn', deliveriesToday: 'info', lpo: 'warn'
};
export const BADGE_HINT: Record<BadgeKey, string> = {
  expiry: 'expired or critical batches', quarantine: 'customer returns awaiting a decision', verification: 'batches awaiting verification',
  pendingSales: 'sales waiting to synchronize', pendingReceipts: 'deliveries waiting to synchronize', deliveriesToday: 'suppliers expected today',
  lpo: 'proposed LPOs awaiting verification or approval'
};

export interface NavItem { to: string; label: string; icon: IconName; action?: Action; badges?: BadgeKey[] }
export interface NavGroup { id: string; label: string; items: NavItem[] }

export const NAV_GROUPS: NavGroup[] = [
  { id: 'overview', label: 'Overview', items: [{ to: '/', label: 'Dashboard', icon: 'home' }] },
  { id: 'operations', label: 'Daily operations', items: [
    { to: '/sales', label: 'Record Sales', icon: 'cart', action: 'sell', badges: ['pendingSales'] },
    { to: '/receive', label: 'Receive Stock', icon: 'receive', action: 'receive', badges: ['pendingReceipts', 'deliveriesToday'] },
    { to: '/transfers', label: 'Stock Transfers', icon: 'transfer', action: 'transfer', badges: ['verification'] },
    { to: '/returns', label: 'Returns & Processing', icon: 'undo', action: 'customer_return', badges: ['quarantine'] },
    { to: '/adjustments', label: 'Adjustments & Wastage', icon: 'sliders', action: 'wastage' }
  ] },
  { id: 'inventory', label: 'Inventory', items: [
    { to: '/ledger', label: 'Batch Ledger', icon: 'list' },
    { to: '/expiry', label: 'Expiry Monitor', icon: 'clock', badges: ['expiry'] },
    { to: '/movements', label: 'Stock Movements', icon: 'activity' }
  ] },
  { id: 'analytics', label: 'Analytics', items: [
    { to: '/analytics', label: 'Sales Analytics', icon: 'chart' },
    { to: '/forecasts', label: 'Demand Forecasting', icon: 'activity' },
    { to: '/expiry-risk', label: 'Expiry-Risk Analysis', icon: 'clock' },
    { to: '/analytics/readiness', label: 'Data Readiness', icon: 'check' }
  ] },
  { id: 'purchasing', label: 'Purchasing', items: [
    { to: '/planner', label: 'Order Planner', icon: 'list', action: 'adjust' },
    { to: '/lpos', label: 'Proposed LPOs', icon: 'receive', action: 'adjust', badges: ['lpo'] },
    { to: '/official-lpos', label: 'Official LPO Register', icon: 'check', action: 'receive' },
    { to: '/supplier-performance', label: 'Supplier Performance', icon: 'truck' }
  ] },
  { id: 'catalogue', label: 'Catalogue', items: [
    { to: '/products', label: 'Products', icon: 'tag' },
    { to: '/suppliers', label: 'Suppliers', icon: 'truck' },
    { to: '/schedules', label: 'Supplier Schedules', icon: 'calendar' }
  ] },
  { id: 'system', label: 'System', items: [{ to: '/settings', label: 'Settings', icon: 'gear' }] }
];

export interface QuickAction { to: string; label: string; hint: string; icon: IconName; action: Action }
export const QUICK_ACTIONS: QuickAction[] = [
  { to: '/sales', label: 'Record sales', hint: 'Scan or type a code; FEFO picks the batch', icon: 'cart', action: 'sell' },
  { to: '/receive', label: 'Receive stock', hint: 'Log a delivery with batches and expiry dates', icon: 'receive', action: 'receive' },
  { to: '/transfers', label: 'Transfer stock', hint: 'Move between chiller, freezer and quarantine', icon: 'transfer', action: 'transfer' },
  { to: '/returns', label: 'Process returns', hint: 'Customer and supplier returns, expiry disposal', icon: 'undo', action: 'customer_return' },
  { to: '/adjustments', label: 'Record wastage', hint: 'Damaged, spilled or missing packets', icon: 'sliders', action: 'wastage' }
];

/** Menu groups the signed-in role may use. The database enforces the same rules; this only hides what would be refused. */
export function visibleGroups(role: MemberRole | null): NavGroup[] {
  return NAV_GROUPS
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.action || can(role, i.action)) }))
    .filter((g) => g.items.length > 0);
}
export const visibleQuickActions = (role: MemberRole | null) => QUICK_ACTIONS.filter((a) => can(role, a.action));

/** Finds the nav item (and its group) for a URL, including sub-pages such as /ledger/<batch id>. */
export function locate(pathname: string): { group: NavGroup; item: NavItem } | null {
  let best: { group: NavGroup; item: NavItem } | null = null;
  for (const group of NAV_GROUPS) for (const item of group.items) {
    const hit = item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`);
    if (hit && (!best || item.to.length > best.item.to.length)) best = { group, item };
  }
  return best;
}
