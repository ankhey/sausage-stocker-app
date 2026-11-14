import { describe, expect, it } from 'vitest';
import { deliveryAfter, missedToday, nextReliable, ScheduleException, ScheduleRule, upcomingOpportunities, validateException } from '../src/domain/schedule';
import { leadTimeFor, OrderRecord, performanceOf, percentile } from '../src/domain/supplierPerformance';

// 2026-11-01 is a Sunday. Days: 0 Sun, 1 Mon, 2 Tue, 3 Wed, 4 Thu, 5 Fri, 6 Sat.
const S1 = 's1', S3 = 's3';
const supplier1: ScheduleRule[] = [
  { id: 'a', supplierId: S1, orderDow: 0, deliveryDow: 2, type: 'regular', cutoffTime: null, active: true },      // Sun -> Tue
  { id: 'b', supplierId: S1, orderDow: 4, deliveryDow: 6, type: 'regular', cutoffTime: null, active: true },      // Thu -> Sat
  { id: 'c', supplierId: S1, orderDow: 3, deliveryDow: 5, type: 'occasional', cutoffTime: null, active: true }    // Wed -> Fri (occasional)
];
const supplier3: ScheduleRule[] = [
  { id: 'x', supplierId: S3, orderDow: 1, deliveryDow: 3, type: 'regular', cutoffTime: null, active: true },      // Mon -> Wed
  { id: 'y', supplierId: S3, orderDow: 5, deliveryDow: 6, type: 'regular', cutoffTime: null, active: true }       // Fri -> Sat
];
const sunday = { date: '2026-11-01', time: '08:00' };
const brief = (o: ReturnType<typeof upcomingOpportunities>) => o.map((x) => `${x.orderDate}>${x.deliveryDate}${x.needsConfirmation ? '?' : ''}`);

describe('delivery date calculation', () => {
  it('finds the first matching weekday strictly after the order date', () => {
    expect(deliveryAfter('2026-11-01', 2)).toBe('2026-11-03');   // Sun -> Tue
    expect(deliveryAfter('2026-11-06', 6)).toBe('2026-11-07');   // Fri -> Sat
    expect(deliveryAfter('2026-11-07', 6)).toBe('2026-11-14');   // same weekday waits a full week
  });
});

describe('Supplier 1: two regular routes and one occasional route', () => {
  const opps = upcomingOpportunities(supplier1, [], sunday, { horizonDays: 7 });
  it('lists Sunday->Tuesday, Wednesday->Friday (occasional), Thursday->Saturday and the next Sunday', () => {
    expect(brief(opps)).toEqual(['2026-11-01>2026-11-03', '2026-11-04>2026-11-06?', '2026-11-05>2026-11-07', '2026-11-08>2026-11-10']);
  });
  it('requires availability confirmation for the occasional route only', () => {
    expect(opps.map((o) => o.needsConfirmation)).toEqual([false, true, false, false]);
    expect(opps[1].label).toMatch(/Wednesday → delivery Friday/);
  });
  it('does not rely on an unconfirmed occasional route, but does once it is confirmed', () => {
    const wed = '2026-11-04';
    expect(nextReliable(upcomingOpportunities(supplier1, [], { date: wed, time: '08:00' }, { horizonDays: 2 }))!.orderDate).toBe('2026-11-05');
    const confirmed: ScheduleException[] = [{ supplierId: S1, scheduleId: 'c', date: wed, kind: 'confirmed', deliveryDate: null, cutoffTime: null }];
    expect(nextReliable(upcomingOpportunities(supplier1, confirmed, { date: wed, time: '08:00' }, { horizonDays: 2 }))!.orderDate).toBe(wed);
  });
});

describe('Supplier 3: two regular routes', () => {
  it('lists Monday->Wednesday and Friday->Saturday', () => {
    const o = upcomingOpportunities(supplier3, [], { date: '2026-11-02', time: '08:00' }, { horizonDays: 6 });
    expect(brief(o)).toEqual(['2026-11-02>2026-11-04', '2026-11-06>2026-11-07']);
  });
});

describe('Supplier 2: no fixed schedule', () => {
  it('has no scheduled opportunities (orders follow stock need and learned lead time)', () => {
    expect(upcomingOpportunities([], [], sunday)).toEqual([]);
  });
});

describe('order cutoffs', () => {
  const withCutoff = supplier1.map((r) => (r.id === 'a' ? { ...r, cutoffTime: '10:00:00' } : r));
  it('moves to the next valid opportunity once a known cutoff has passed', () => {
    const o = upcomingOpportunities(withCutoff, [], { date: '2026-11-01', time: '11:30' }, { horizonDays: 7 });
    expect(o[0].orderDate).toBe('2026-11-04');
  });
  it('keeps today open before the cutoff', () => {
    const o = upcomingOpportunities(withCutoff, [], { date: '2026-11-01', time: '09:59' }, { horizonDays: 0 });
    expect(o[0]).toMatchObject({ orderDate: '2026-11-01', cutoff: '10:00', cutoffUnknown: false });
  });
  it('never invents a cutoff: an unknown one stays unknown and today stays open', () => {
    const o = upcomingOpportunities(supplier1, [], { date: '2026-11-01', time: '23:00' }, { horizonDays: 0 });
    expect(o[0]).toMatchObject({ cutoff: null, cutoffUnknown: true });
  });
  it('reports a missed cutoff for alerts', () => {
    const m = missedToday(withCutoff, [], { date: '2026-11-01', time: '11:30' });
    expect(m).toHaveLength(1);
    expect(m[0].missed).toBe(true);
  });
});

describe('schedule exceptions and temporary changes', () => {
  it('removes a route on a day the supplier is unavailable', () => {
    const ex: ScheduleException[] = [{ supplierId: S1, scheduleId: null, date: '2026-11-05', kind: 'unavailable', deliveryDate: null, cutoffTime: null }];
    expect(brief(upcomingOpportunities(supplier1, ex, sunday, { horizonDays: 7 }))).not.toContain('2026-11-05>2026-11-07');
  });
  it('adds an extra one-off order with its own delivery date', () => {
    const ex: ScheduleException[] = [{ supplierId: S3, scheduleId: null, date: '2026-11-03', kind: 'extra', deliveryDate: '2026-11-05', cutoffTime: '14:00', note: 'holiday stock' }];
    const o = upcomingOpportunities(supplier3, ex, { date: '2026-11-02', time: '08:00' }, { horizonDays: 2 });
    expect(o.find((x) => x.type === 'extra')).toMatchObject({ orderDate: '2026-11-03', deliveryDate: '2026-11-05', cutoff: '14:00' });
  });
  it('applies a one-day cutoff override', () => {
    const ex: ScheduleException[] = [{ supplierId: S3, scheduleId: 'x', date: '2026-11-02', kind: 'cutoff_override', deliveryDate: null, cutoffTime: '09:00' }];
    const o = upcomingOpportunities(supplier3, ex, { date: '2026-11-02', time: '10:00' }, { horizonDays: 0, includeMissed: true });
    expect(o[0]).toMatchObject({ cutoff: '09:00', missed: true });
  });
  it('ignores inactive routes', () => {
    expect(upcomingOpportunities(supplier1.map((r) => ({ ...r, active: false })), [], sunday)).toEqual([]);
  });
});

describe('supplier performance and lead-time learning (Supplier 2)', () => {
  const order = (o: string, a: string | null, p: string | null = null): OrderRecord => ({ supplierId: 's2', orderDate: o, promisedDate: p, arrivalDate: a });
  const real = [order('2026-10-01', '2026-10-04'), order('2026-10-08', '2026-10-14'), order('2026-10-15', '2026-10-19'), order('2026-10-22', '2026-10-27'), order('2026-10-29', '2026-11-01')];
  it('computes average and conservative (80th percentile) lead time from real arrivals', () => {
    const p = performanceOf('s2', real, []);
    expect(p.samples).toBe(5);
    expect(p.avgLeadDays).toBeCloseTo(4.2, 5);
    expect(p.p80LeadDays).toBe(5);
    expect(p.maxLeadDays).toBe(6);
    expect(percentile([3, 3, 4, 5, 6], 0.8)).toBe(5);
  });
  it('ignores orders that have not arrived yet', () => {
    expect(performanceOf('s2', [...real, order('2026-11-01', null)], []).samples).toBe(5);
  });
  it('says the lead time is unknown with fewer than 3 real deliveries and asks for a delivery confirmation', () => {
    const lt = leadTimeFor(performanceOf('s2', real.slice(0, 2), []), null);
    expect(lt).toMatchObject({ days: null, basis: 'unknown', confidence: 'low', needsDeliveryConfirmation: true });
  });
  it('uses the 80th percentile rather than the average once there is history, and marks thin history low confidence', () => {
    const lt = leadTimeFor(performanceOf('s2', real.slice(0, 4), []), null);     // lead times 3,6,4,5
    expect(lt.basis).toBe('history');
    expect(lt.days).toBe(6);
    expect(lt.confidence).toBe('low');
    expect(lt.needsDeliveryConfirmation).toBe(true);
    expect(leadTimeFor(performanceOf('s2', real, []), null).confidence).toBe('medium');
  });
  it('measures on-time rate and delays against promised dates', () => {
    const p = performanceOf('s2', [order('2026-10-01', '2026-10-04', '2026-10-04'), order('2026-10-08', '2026-10-12', '2026-10-10'), order('2026-10-15', '2026-10-17', '2026-10-17')], []);
    expect(p.onTimeRate).toBeCloseTo(2 / 3, 5);
    expect(p.delayedCount).toBe(1);
    expect(p.avgDelayDays).toBeCloseTo(2 / 3, 1);
  });
  it('keeps a scheduled supplier on its published schedule, adding a delay buffer only after enough history', () => {
    expect(leadTimeFor(performanceOf('s1', [], []), 2)).toMatchObject({ days: 2, basis: 'schedule', confidence: 'low', delayBufferDays: 0 });
    const late = ['01', '08', '15', '22', '29'].map((d) => ({ supplierId: 's1', orderDate: `2026-10-${d}`, promisedDate: `2026-10-${String(+d + 2).padStart(2, '0')}`, arrivalDate: `2026-10-${String(+d + 3).padStart(2, '0')}` }));
    expect(leadTimeFor(performanceOf('s1', late, []), 2)).toMatchObject({ days: 3, delayBufferDays: 1 });
  });
  it('measures remaining shelf life on receipt from real batches', () => {
    const p = performanceOf('s2', [], [{ supplierId: 's2', deliveryDate: '2026-10-01', printedExpiry: '2026-10-11' }, { supplierId: 's2', deliveryDate: '2026-10-08', printedExpiry: '2026-10-22' }]);
    expect(p.avgShelfLifeOnReceipt).toBe(12);
  });
});

describe('exception form validation', () => {
  const ok = { kind: 'unavailable' as const, date: '2026-11-05', deliveryDate: '', cutoffTime: '' };
  it('accepts a simple unavailable day and a confirmation', () => {
    expect(validateException(ok)).toEqual([]);
    expect(validateException({ ...ok, kind: 'confirmed' })).toEqual([]);
  });
  it('requires a kind and an order date', () => {
    expect(validateException({ ...ok, kind: '' }).join()).toMatch(/kind/);
    expect(validateException({ ...ok, date: '' }).join()).toMatch(/order date/);
  });
  it('requires an extra order to have a delivery date after the order date', () => {
    expect(validateException({ ...ok, kind: 'extra' }).join()).toMatch(/delivery date/);
    expect(validateException({ ...ok, kind: 'extra', deliveryDate: '2026-11-05' }).join()).toMatch(/after the order date/);
    expect(validateException({ ...ok, kind: 'extra', deliveryDate: '2026-11-07' })).toEqual([]);
  });
  it('requires a cutoff override to give the time, and rejects a malformed time', () => {
    expect(validateException({ ...ok, kind: 'cutoff_override' }).join()).toMatch(/cutoff time/);
    expect(validateException({ ...ok, kind: 'cutoff_override', cutoffTime: '25:99' }).join()).toMatch(/HH:MM/);
    expect(validateException({ ...ok, kind: 'cutoff_override', cutoffTime: '09:30' })).toEqual([]);
  });
});
