/** Pure sales-analytics rules (no database, no React). Every figure is derived from completed sale records. */

export interface SaleFact {
  sale_date: string; product_id: string; category: 'cooked' | 'uncooked'; storage_condition: 'chilled' | 'frozen';
  supplier_id: string; supplier_name: string; quantity: number; unit_price: number | null; unit_cost: number | null;
}
export interface FactFilters { from: string; to: string; productId: string; category: string; supplierId: string; storage: string }
export type Granularity = 'day' | 'week' | 'month';

export const filterFacts = (facts: SaleFact[], f: FactFilters) => facts.filter((x) =>
  x.sale_date >= f.from && x.sale_date <= f.to && (!f.productId || x.product_id === f.productId) &&
  (!f.category || x.category === f.category) && (!f.supplierId || x.supplier_id === f.supplierId) &&
  (!f.storage || x.storage_condition === f.storage));

const MS = 86_400_000;
const parse = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => iso(parse(d) + n * MS);
export const daysInRange = (from: string, to: string) => Math.max(Math.round((parse(to) - parse(from)) / MS) + 1, 0);

/** Day = the date itself; week = the Monday that starts it; month = YYYY-MM. */
export function bucketKey(date: string, g: Granularity): string {
  if (g === 'day') return date;
  if (g === 'month') return date.slice(0, 7);
  const dow = (new Date(parse(date)).getUTCDay() + 6) % 7;     // Monday = 0
  return addDays(date, -dow);
}

export interface Bucket { key: string; packets: number; days: number }
/** Packets per bucket, including empty buckets so a quiet week shows as zero rather than disappearing. */
export function seriesByBucket(facts: SaleFact[], g: Granularity, from: string, to: string): Bucket[] {
  const order: string[] = [];
  const map = new Map<string, Bucket>();
  for (let d = from, n = daysInRange(from, to); n > 0; d = addDays(d, 1), n--) {
    const k = bucketKey(d, g);
    if (!map.has(k)) { map.set(k, { key: k, packets: 0, days: 0 }); order.push(k); }
    (map.get(k) as Bucket).days++;
  }
  for (const x of facts) { const b = map.get(bucketKey(x.sale_date, g)); if (b) b.packets += x.quantity; }
  return order.map((k) => map.get(k) as Bucket);
}

export interface Totals {
  packets: number; avgPerDay: number; daysWithSales: number;
  salesValue: number; valueCoverage: number;          // value counts only lines with a recorded price; coverage = share of lines priced
  grossProfit: number; profitCoverage: number;        // needs price AND cost; NOT net profit, NOT audited accounting
}
export function totals(facts: SaleFact[], periodDays: number): Totals {
  let packets = 0, value = 0, valueLines = 0, profit = 0, profitLines = 0;
  for (const x of facts) {
    packets += x.quantity;
    if (x.unit_price !== null) { value += x.quantity * x.unit_price; valueLines++; }
    if (x.unit_price !== null && x.unit_cost !== null) { profit += x.quantity * (x.unit_price - x.unit_cost); profitLines++; }
  }
  return {
    packets, avgPerDay: periodDays > 0 ? packets / periodDays : 0, daysWithSales: new Set(facts.map((x) => x.sale_date)).size,
    salesValue: value, valueCoverage: facts.length ? valueLines / facts.length : 0,
    grossProfit: profit, profitCoverage: facts.length ? profitLines / facts.length : 0
  };
}

export interface ProductTotal { productId: string; packets: number; daysWithSales: number; avgPerDay: number; lastSale: string | null }
export function productTotals(facts: SaleFact[], periodDays: number): ProductTotal[] {
  const m = new Map<string, { packets: number; days: Set<string>; last: string }>();
  for (const x of facts) {
    const e = m.get(x.product_id) ?? { packets: 0, days: new Set<string>(), last: '' };
    e.packets += x.quantity; e.days.add(x.sale_date); if (x.sale_date > e.last) e.last = x.sale_date;
    m.set(x.product_id, e);
  }
  return [...m.entries()].map(([productId, e]) => ({
    productId, packets: e.packets, daysWithSales: e.days.size, avgPerDay: periodDays > 0 ? e.packets / periodDays : 0, lastSale: e.last || null
  })).sort((a, b) => b.packets - a.packets || a.productId.localeCompare(b.productId));
}

export function groupPackets<K extends string>(facts: SaleFact[], key: (x: SaleFact) => K): { key: K; packets: number }[] {
  const m = new Map<K, number>();
  for (const x of facts) m.set(key(x), (m.get(key(x)) ?? 0) + x.quantity);
  return [...m.entries()].map(([k, packets]) => ({ key: k, packets })).sort((a, b) => b.packets - a.packets);
}

/**
 * Active products selling below `threshold` packets/day (including products with no sales at all).
 * Products introduced in the last 14 days are skipped: a new product has not had time to sell.
 */
export function slowMovers(
  products: { id: string; created_at?: string }[], totalsByProduct: ProductTotal[], today: string, threshold = 0.5
): { productId: string; avgPerDay: number; packets: number }[] {
  const sold = new Map(totalsByProduct.map((t) => [t.productId, t]));
  return products
    .filter((p) => !p.created_at || p.created_at.slice(0, 10) <= addDays(today, -14))
    .map((p) => ({ productId: p.id, avgPerDay: sold.get(p.id)?.avgPerDay ?? 0, packets: sold.get(p.id)?.packets ?? 0 }))
    .filter((r) => r.avgPerDay < threshold)
    .sort((a, b) => a.avgPerDay - b.avgPerDay);
}

export type Trend = 'rising' | 'declining' | 'steady' | 'insufficient';
export interface DemandChange { productId: string; first: number; second: number; pct: number | null; trend: Trend }
/** Compares per-day sales in the first and second half of the range. Needs >= 14 days and >= minPackets in total. */
export function demandChange(facts: SaleFact[], from: string, to: string, minPackets = 6): DemandChange[] {
  const days = daysInRange(from, to);
  const half = Math.floor(days / 2);
  const mid = addDays(from, half);
  const perProduct = new Map<string, { a: number; b: number }>();
  for (const x of facts) {
    const e = perProduct.get(x.product_id) ?? { a: 0, b: 0 };
    if (x.sale_date < mid) e.a += x.quantity; else e.b += x.quantity;
    perProduct.set(x.product_id, e);
  }
  return [...perProduct.entries()].map(([productId, e]) => {
    const a = e.a / Math.max(half, 1), b = e.b / Math.max(days - half, 1);
    if (days < 14 || e.a + e.b < minPackets) return { productId, first: a, second: b, pct: null, trend: 'insufficient' as Trend };
    const pct = a > 0 ? (b - a) / a : null;
    const trend: Trend = pct === null ? (b > 0 ? 'rising' : 'steady') : pct >= 0.25 ? 'rising' : pct <= -0.25 ? 'declining' : 'steady';
    return { productId, first: a, second: b, pct, trend };
  });
}

// ----- stock-out (possibly demand-censored) days -----------------------------------------------------
export interface NetDay { product_id: string; day: string; net_sellable: number | null }

/**
 * Days in [from, to] on which a product's on-hand sellable stock was zero at close of day, counted from its
 * first stock movement. Sales on such days may have been cut short by lack of stock, so they are treated as
 * POSSIBLY DEMAND-CENSORED rather than as ordinary zero-demand days. Expired or held stock still counts as on hand
 * in this derivation, so some real stock-outs are not detected; treat the result as a lower bound.
 */
export function stockoutDays(rows: NetDay[], from: string, to: string): Map<string, Set<string>> {
  const byProduct = new Map<string, NetDay[]>();
  for (const r of rows) (byProduct.get(r.product_id) ?? byProduct.set(r.product_id, []).get(r.product_id) as NetDay[]).push(r);
  const out = new Map<string, Set<string>>();
  for (const [pid, list] of byProduct) {
    list.sort((a, b) => a.day.localeCompare(b.day));
    const net = new Map(list.map((r) => [r.day, r.net_sellable ?? 0]));
    const set = new Set<string>();
    let closing = 0;
    for (let d = list[0].day; d <= to; d = addDays(d, 1)) {
      closing += net.get(d) ?? 0;
      if (d >= from && closing <= 0) set.add(d);
    }
    out.set(pid, set);
  }
  return out;
}
