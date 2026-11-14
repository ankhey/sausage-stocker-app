import { describe, expect, it } from 'vitest';
import { compareOptions, Demand, evaluateOption, planProduct, StockBatch, SupplierOption } from '../src/domain/purchasing';

const TODAY = '2026-11-02';
const demand = (e: number, sigma = 2): Demand => ({ expected: Array(40).fill(e), low: Array(40).fill(e * 0.5), high: Array(40).fill(e * 1.5), sigma, confidence: 'high' });
const batch = (id: string, quantity: number, daysLeft: number): StockBatch => ({ id, quantity, daysLeft, receivedDate: '2026-10-25', unitCost: 100 });
const opt = (o: Partial<SupplierOption> = {}): SupplierOption => ({
  supplierId: 'a', supplierName: 'Supplier A', unitCost: 100, moq: null, packMultiple: null, orderDate: TODAY, deliveryDate: '2026-11-04',
  cutoff: '10:00', cutoffUnknown: false, needsConfirmation: false, confirmed: true, nextDeliveryDate: '2026-11-07', delayBufferDays: 0,
  leadConfidence: 'high', needsDeliveryConfirmation: false, onTimeRate: 1, shelfLifeDays: 10, shelfLifeAssumed: false, ...o
});

describe('purchasing quantity (batch-level simulation)', () => {
  it('orders the packets forecast demand needs after delivery, plus a safety buffer', () => {
    const r = evaluateOption([batch('s', 15, 10)], demand(10), opt(), TODAY);
    expect(r.unmetBeforeDelivery).toBe(5);                    // stock runs out on day 1: no order can fix the gap before delivery
    expect(r.rawNeed).toBe(35);                               // 3 protection days x 10 + 1.28 x 2 x sqrt(3) = 34.4 -> 35
    expect(r.quantity).toBe(35);
    expect(r.limitedBy).toBe('none');
    expect(r.orderValue).toBe(3500);
  });
  it('orders nothing when usable stock already covers the protection window', () => {
    expect(evaluateOption([batch('big', 500, 30)], demand(10), opt(), TODAY).quantity).toBe(0);
  });
  it('never counts expired stock as supply', () => {
    const withExpired = evaluateOption([batch('old', 100, -1), batch('s', 15, 10)], demand(10), opt(), TODAY);
    expect(withExpired.quantity).toBe(35);
  });
  it('does not count packets that will expire before they are needed', () => {
    const a = evaluateOption([batch('x', 40, 1)], demand(10), opt(), TODAY);   // expires on day 1, before the day-2 delivery
    const b = evaluateOption([], demand(10), opt(), TODAY);
    expect(a.quantity).toBe(b.quantity);
  });
  it('reduces the order by confirmed incoming stock', () => {
    const r = evaluateOption([batch('s', 15, 10)], demand(10), opt(), TODAY, [{ arrivalDate: '2026-11-04', quantity: 35, shelfLifeDays: 10 }]);
    expect(r.quantity).toBe(0);
  });
  it('respects the supplier minimum order quantity', () => {
    const r = evaluateOption([batch('s', 15, 10)], demand(10), opt({ moq: 50 }), TODAY);
    expect(r.quantity).toBe(50);
    expect(r.limitedBy).toBe('moq');
  });
  it('rounds up to the supplier pack size', () => {
    const r = evaluateOption([batch('s', 15, 10)], demand(10), opt({ packMultiple: 24 }), TODAY);
    expect(r.quantity).toBe(48);
    expect(r.limitedBy).toBe('pack');
  });
});

describe('expiry constraints on purchasing', () => {
  it('cuts the order so the new batch is not expected to expire unsold', () => {
    // No fixed schedule (7 review days) but a short shelf life of 4 days: only about 15 of the 25 packets needed could sell in time.
    const r = evaluateOption([], demand(3, 1), opt({ nextDeliveryDate: null, shelfLifeDays: 4 }), TODAY);
    expect(r.rawNeed).toBe(25);
    expect(r.limitedBy).toBe('expiry');
    expect(r.lossShare).toBeLessThanOrEqual(0.1);
    expect(r.quantity).toBeLessThan(r.rawNeed);
    expect(r.quantity).toBeGreaterThan(14);
  });
  it('recommends nothing when even the minimum order would expire unsold', () => {
    const r = evaluateOption([], demand(2, 0.5), opt({ moq: 60 }), TODAY);
    expect(r.quantity).toBe(0);
    expect(r.limitedBy).toBe('expiry_veto');
  });
  it('reports expected expiry loss and its value', () => {
    const r = evaluateOption([], demand(2, 0.5), opt({ moq: 60, shelfLifeDays: 10 }), TODAY, [], { serviceZ: 1.28, maxExpiryLossShare: 1, reviewDays: 7, defaultPenaltyShare: 0.25, horizonCap: 90 });
    expect(r.quantity).toBe(60);
    expect(r.expiryLossPackets).toBeGreaterThan(30);
    expect(r.expiryLossValue).toBe(r.expiryLossPackets * 100);
  });
});

describe('supplier comparison', () => {
  const slowCheap = opt({ supplierId: 'cheap', supplierName: 'Cheap & slow', unitCost: 100, deliveryDate: '2026-11-06', nextDeliveryDate: '2026-11-09' });
  const fastDear = opt({ supplierId: 'fast', supplierName: 'Fast & dearer', unitCost: 110, deliveryDate: '2026-11-04', nextDeliveryDate: '2026-11-07' });
  const run = (stock: StockBatch[], extra: Parameters<typeof evaluateOption>[5] = undefined) =>
    compareOptions([slowCheap, fastDear].map((o) => evaluateOption(stock, demand(10), o, TODAY, [], extra)), 200);

  it('prefers the faster, dearer supplier when the cheaper one would leave demand unmet', () => {
    const { ranked } = run([batch('s', 15, 10)]);
    expect(ranked[0].supplierId).toBe('fast');
    expect(ranked[1].components!.lostSales).toBeGreaterThan(ranked[0].components!.lostSales);
  });
  it('prefers the cheaper supplier when current stock lasts until either delivery', () => {
    const { ranked } = run([batch('s', 40, 10)]);      // 40 packets cover days 0-3: no lost sales with either supplier
    expect(ranked[0].supplierId).toBe('cheap');
  });
  it('does not rank an unconfirmed occasional route, but lists it', () => {
    const occasional = opt({ supplierId: 'occ', supplierName: 'Occasional', needsConfirmation: true, confirmed: false });
    const { ranked, excluded } = compareOptions([evaluateOption([batch('s', 15, 10)], demand(10), occasional, TODAY), evaluateOption([batch('s', 15, 10)], demand(10), fastDear, TODAY)], 200);
    expect(ranked.map((r) => r.supplierId)).toEqual(['fast']);
    expect(excluded.map((r) => r.supplierId)).toEqual(['occ']);
  });
  it('gives the reason for the choice from the calculated components', () => {
    const plan = planProduct({ productId: 'p', productName: 'Beef', today: TODAY, stock: [batch('s', 15, 10)], demand: demand(10), options: [slowCheap, fastDear], sellingPrice: 200 });
    expect(plan.recommended!.supplierId).toBe('fast');
    expect(plan.reasons.join(' ')).toMatch(/Cheap & slow ranks lower mainly because of lost sales/);
  });
});

describe('planning a product', () => {
  const base = { productId: 'p', productName: 'Beef', today: TODAY, stock: [batch('s', 15, 10)], demand: demand(10), options: [opt()], sellingPrice: 200 };
  it('recommends an order, with urgency from the order date', () => {
    const p = planProduct(base);
    expect(p.status).toBe('order');
    expect(p.urgency).toBe('today');
    expect(p.recommended!.quantity).toBe(35);
  });
  it('says no order is needed when stock covers demand', () => {
    const p = planProduct({ ...base, stock: [batch('big', 500, 30)] });
    expect(p.status).toBe('no_order');
    expect(p.reasons.join(' ')).toMatch(/No order needed/);
  });
  it('does not invent a quantity without a forecast or without a supplier', () => {
    expect(planProduct({ ...base, demand: null }).status).toBe('no_forecast');
    expect(planProduct({ ...base, options: [] }).status).toBe('no_supplier');
  });
  it('asks for confirmation when only an unconfirmed occasional route exists', () => {
    const p = planProduct({ ...base, options: [opt({ needsConfirmation: true, confirmed: false })] });
    expect(p.status).toBe('confirm_needed');
    expect(p.recommended).toBeNull();
  });
  it('flags assumptions: unknown cutoff, uncertain delivery and assumed shelf life', () => {
    const p = planProduct({ ...base, options: [opt({ cutoff: null, cutoffUnknown: true, needsDeliveryConfirmation: true, leadConfidence: 'low', shelfLifeAssumed: true })] });
    const text = p.assumptions.join(' ');
    expect(text).toMatch(/cutoff time is not recorded/);
    expect(text).toMatch(/confirm the expected delivery date/);
    expect(text).toMatch(/working reference/);
    expect(p.confidence).toBe('low');
  });
});
