import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { locate, NAV_GROUPS, QUICK_ACTIONS, visibleGroups, visibleQuickActions } from '../src/nav';

const app = readFileSync('src/App.tsx', 'utf8');
const routes = new Set<string>([...app.matchAll(/path="([^"]+)"/g)].map((m) => `/${m[1]}`));
if (app.includes('<Route index')) routes.add('/');
const items = NAV_GROUPS.flatMap((g) => g.items);
// A route such as /lpos/:id also serves /lpos/new (the editor opens in "new" mode), so links are matched against route patterns.
const patterns = [...routes].map((r) => new RegExp(`^${r.replace(/:[^/]+/g, '[^/]+')}$`));
const isRoute = (path: string) => patterns.some((p) => p.test(path));
const labels = (role: Parameters<typeof visibleGroups>[0]) => visibleGroups(role).flatMap((g) => g.items.map((i) => i.label));

describe('navigation maps to real pages', () => {
  it('every menu item opens an existing route (no placeholders)', () => {
    for (const i of items) { expect(i.to.startsWith('/')).toBe(true); expect(routes.has(i.to)).toBe(true); }
  });
  it('menu paths are unique', () => { expect(new Set(items.map((i) => i.to)).size).toBe(items.length); });
  it('every page route is reachable from the menu (nothing orphaned)', () => {
    const reachable = new Set(items.map((i) => i.to));
    for (const r of routes) if (r !== '/*' && !r.includes(':')) expect(reachable.has(r)).toBe(true);
  });
  it('every quick action opens a route that is also in the menu', () => {
    const paths = new Set(items.map((i) => i.to));
    for (const a of QUICK_ACTIONS) { expect(routes.has(a.to)).toBe(true); expect(paths.has(a.to)).toBe(true); }
  });
  it('every literal link in the app points at an existing route', () => {
    const files: string[] = [];
    (function walk(d: string) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : p.endsWith('.tsx') && files.push(p); } })('src');
    for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/\bto="(\/[^"?#]*)"/g)) expect(isRoute(m[1])).toBe(true);
  });
  it('finds the menu item for sub-pages such as a batch history', () => {
    expect(locate('/ledger/abc-123')?.item.label).toBe('Batch Ledger');
    expect(locate('/')?.item.label).toBe('Dashboard');
    expect(locate('/nope')).toBeNull();
  });
});

describe('menu and quick actions respect roles (mirrors the database rules)', () => {
  it('owner and admin see every page', () => {
    expect(labels('owner')).toHaveLength(items.length);
    expect(labels('admin')).toHaveLength(items.length);
  });
  it('a sales operator cannot see receiving, transfers or adjustments', () => {
    const l = labels('sales_operator');
    expect(l).toContain('Record Sales'); expect(l).toContain('Returns & Processing');
    for (const hidden of ['Receive Stock', 'Stock Transfers', 'Adjustments & Wastage']) expect(l.includes(hidden)).toBe(false);
  });
  it('an inventory operator can receive, transfer and record wastage', () => {
    const l = labels('inventory_operator');
    for (const shown of ['Receive Stock', 'Stock Transfers', 'Adjustments & Wastage', 'Record Sales']) expect(l).toContain(shown);
  });
  it('quick actions are filtered by permission', () => {
    expect(visibleQuickActions('owner')).toHaveLength(5);
    expect(visibleQuickActions('sales_operator').map((a) => a.to)).toEqual(['/sales', '/returns']);
    expect(visibleQuickActions(null)).toHaveLength(0);
  });
});
