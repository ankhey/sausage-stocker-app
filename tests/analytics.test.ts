import { describe, expect, it } from 'vitest';
import {
  bucketKey, demandChange, filterFacts, productTotals, SaleFact, seriesByBucket, slowMovers, stockoutDays, totals
} from '../src/domain/analytics';
import { assessReadiness, ReadinessStats } from '../src/domain/readiness';

const f = (o: Partial<SaleFact>): SaleFact => ({
  sale_date: '2026-10-05', product_id: 'p1', category: 'uncooked', storage_condition: 'chilled', supplier_id: 's1', supplier_name: 'S1',
  quantity: 2, unit_price: 100, unit_cost: 60, ...o
});

describe('sales buckets', () => {
  it('uses Monday as the start of a week and YYYY-MM for months', () => {
    expect(bucketKey('2026-10-04', 'week')).toBe('2026-09-28');   // Sunday belongs to the week starting Monday 28 Sep
    expect(bucketKey('2026-10-05', 'week')).toBe('2026-10-05');   // Monday
    expect(bucketKey('2026-10-31', 'month')).toBe('2026-10');
  });
  it('keeps empty periods as zero instead of dropping them', () => {
    const s = seriesByBucket([f({ sale_date: '2026-10-05', quantity: 4 })], 'day', '2026-10-04', '2026-10-06');
    expect(s.map((b) => [b.key, b.packets])).toEqual([['2026-10-04', 0], ['2026-10-05', 4], ['2026-10-06', 0]]);
  });
  it('sums a week from its days', () => {
    const facts = [f({ sale_date: '2026-10-05', quantity: 3 }), f({ sale_date: '2026-10-07', quantity: 5 }), f({ sale_date: '2026-10-12', quantity: 1 })];
    expect(seriesByBucket(facts, 'week', '2026-10-05', '2026-10-18').map((b) => b.packets)).toEqual([8, 1]);
  });
});

describe('totals, filters and value', () => {
  const facts = [f({ quantity: 3 }), f({ product_id: 'p2', category: 'cooked', supplier_id: 's2', quantity: 5, unit_price: null }), f({ sale_date: '2026-09-01', quantity: 9 })];
  it('filters by date range, product, category, supplier and storage', () => {
    const base = { from: '2026-10-01', to: '2026-10-31', productId: '', category: '', supplierId: '', storage: '' };
    expect(filterFacts(facts, base)).toHaveLength(2);
    expect(filterFacts(facts, { ...base, category: 'cooked' })).toHaveLength(1);
    expect(filterFacts(facts, { ...base, supplierId: 's1' })).toHaveLength(1);
    expect(filterFacts(facts, { ...base, productId: 'p2' })).toHaveLength(1);
  });
  it('values only lines with a recorded price and reports how much is covered', () => {
    const t = totals(facts.slice(0, 2), 10);
    expect(t.packets).toBe(8);
    expect(t.avgPerDay).toBeCloseTo(0.8, 5);
    expect(t.salesValue).toBe(300);          // 3 x 100; the unpriced line adds nothing
    expect(t.valueCoverage).toBeCloseTo(0.5, 5);
    expect(t.grossProfit).toBe(120);         // 3 x (100 - 60); needs price AND cost
  });
  it('ranks products by packets and reports days with sales', () => {
    const p = productTotals([f({ quantity: 1 }), f({ product_id: 'p2', quantity: 7 }), f({ product_id: 'p2', sale_date: '2026-10-06', quantity: 1 })], 10);
    expect(p[0]).toMatchObject({ productId: 'p2', packets: 8, daysWithSales: 2, lastSale: '2026-10-06' });
  });
});

describe('slow movers and demand change', () => {
  it('lists active products below the threshold, including products with no sales, but skips brand-new ones', () => {
    const products = [{ id: 'p1', created_at: '2026-01-01' }, { id: 'p2', created_at: '2026-01-01' }, { id: 'new', created_at: '2026-10-25' }];
    const rows = slowMovers(products, productTotals([f({ quantity: 50 })], 10), '2026-10-28', 0.5);
    expect(rows.map((r) => r.productId)).toEqual(['p2']);
  });
  it('detects a rising product and a declining product, and refuses to judge thin data', () => {
    const mk = (id: string, first: number, second: number) => [f({ product_id: id, sale_date: '2026-10-03', quantity: first }), f({ product_id: id, sale_date: '2026-10-12', quantity: second })];
    const r = demandChange([...mk('up', 5, 20), ...mk('down', 20, 5), ...mk('flat', 10, 10), ...mk('thin', 1, 2)], '2026-10-01', '2026-10-14');
    const t = (id: string) => r.find((x) => x.productId === id)?.trend;
    expect([t('up'), t('down'), t('flat'), t('thin')]).toEqual(['rising', 'declining', 'steady', 'insufficient']);
  });
  it('needs at least 14 days of range before calling a trend', () => {
    expect(demandChange([f({ quantity: 50 })], '2026-10-01', '2026-10-07')[0].trend).toBe('insufficient');
  });
});

describe('stock-out (possibly demand-censored) days', () => {
  it('flags days that close with no stock and carries stock forward across quiet days', () => {
    const rows = [
      { product_id: 'p1', day: '2026-10-01', net_sellable: 10 },
      { product_id: 'p1', day: '2026-10-03', net_sellable: -10 },      // sells out on the 3rd
      { product_id: 'p1', day: '2026-10-06', net_sellable: 8 }         // restocked on the 6th
    ];
    const set = stockoutDays(rows, '2026-10-01', '2026-10-07').get('p1') as Set<string>;
    expect([...set].sort()).toEqual(['2026-10-03', '2026-10-04', '2026-10-05']);
  });
  it('does not treat days before the first stock movement as stock-outs', () => {
    const set = stockoutDays([{ product_id: 'p1', day: '2026-10-05', net_sellable: 5 }], '2026-10-01', '2026-10-08').get('p1') as Set<string>;
    expect(set.size).toBe(0);
  });
});

describe('data-readiness gate', () => {
  const base: ReadinessStats = {
    activeProducts: 10, productsWithSupplier: 10, productsWithSellingPrice: 10, supplierProducts: 12, supplierProductsWithCost: 12,
    inconsistentPrices: 0, batches: 20, salesDays: 60, historyDays: 70, salesItems: 300, salesItemsWithPrice: 300,
    movementProductDays: 200, activeSuppliers: 3, suppliersWithSchedule: 3, completedOrders: 10
  };
  const status = (r: ReturnType<typeof assessReadiness>, id: string) => r.items.find((i) => i.id === id)?.status;
  it('allows high confidence only with enough sales history and availability data', () => {
    expect(assessReadiness(base).forecastCap).toBe('high');
  });
  it('allows no forecast without sales, and only a low-confidence baseline with under 14 sales days', () => {
    expect(assessReadiness({ ...base, salesDays: 0, historyDays: 0 }).forecastCap).toBe('none');
    expect(assessReadiness({ ...base, salesDays: 9, historyDays: 12 }).forecastCap).toBe('low');
    expect(assessReadiness({ ...base, salesDays: 30, historyDays: 40 }).forecastCap).toBe('medium');
  });
  it('classifies each kind of record as verified, incomplete, missing or unreliable', () => {
    const r = assessReadiness({ ...base, productsWithSupplier: 7, supplierProductsWithCost: 0, inconsistentPrices: 2, suppliersWithSchedule: 2, completedOrders: 2 });
    expect(status(r, 'links')).toBe('incomplete');
    expect(status(r, 'costs')).toBe('missing');
    expect(status(r, 'consistency')).toBe('unreliable');
    expect(status(r, 'schedules')).toBe('incomplete');
    expect(status(r, 'deliveries')).toBe('incomplete');
    expect(status(r, 'orders')).toBe('missing');
    expect(r.forecastCap).toBe('medium');            // inconsistent prices cap a would-be "high"
  });
  it('flags a brand-new shop as missing rather than inventing readiness', () => {
    const r = assessReadiness({ ...base, activeProducts: 0, productsWithSupplier: 0, productsWithSellingPrice: 0, supplierProducts: 0, supplierProductsWithCost: 0, batches: 0, salesDays: 0, historyDays: 0, salesItems: 0, salesItemsWithPrice: 0, movementProductDays: 0, activeSuppliers: 0, suppliersWithSchedule: 0, completedOrders: 0 });
    expect(['catalogue', 'sales', 'batches', 'availability', 'costs'].every((id) => status(r, id) === 'missing')).toBe(true);
    expect(r.summary).toMatch(/Not ready/);
  });
});
