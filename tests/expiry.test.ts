import { describe, expect, it } from 'vitest';
import {
  daysBetween, DEFAULT_THRESHOLDS, estimateDemand, estimateExpiryRisk, expiryCategory, validateThresholds
} from '../src/domain/expiry';

describe('expiry categories (thresholds are configurable)', () => {
  it('classifies with the default 2 / 5 / 7 day thresholds', () => {
    const c = (d: number) => expiryCategory(d, DEFAULT_THRESHOLDS);
    expect([c(-1), c(0), c(2), c(3), c(5), c(6), c(7), c(8)]).toEqual(
      ['expired', 'critical', 'critical', 'high', 'high', 'moderate', 'moderate', 'normal']);
  });
  it('honours edited thresholds', () => {
    expect(expiryCategory(4, { critical: 1, high: 3, moderate: 10 })).toBe('moderate');
  });
  it('rejects thresholds that are out of order', () => {
    expect(validateThresholds({ critical: 5, high: 3, moderate: 7 })).toMatch(/Critical/);
    expect(validateThresholds({ critical: 2, high: 5, moderate: 7 })).toBeNull();
    expect(validateThresholds({ critical: 2, high: 5, moderate: -1 })).toMatch(/whole numbers/);
  });
  it('counts days between ISO dates', () => { expect(daysBetween('2026-10-30', '2026-11-02')).toBe(3); });
});

describe('demand estimate and confidence', () => {
  const sales = (n: number, perDay: number, end = '2026-10-28') =>
    Array.from({ length: n }, (_, i) => ({ date: new Date(Date.parse(`${end}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10), packets: perDay }));
  it('has no estimate when there are no sales', () => {
    const d = estimateDemand([], '2026-10-28', null);
    expect(d.perDay).toBeNull();
    expect(d.confidence).toBe('low');
  });
  it('labels a few days of history as low confidence', () => {
    const d = estimateDemand(sales(3, 4), '2026-10-28', null);
    expect(d.confidence).toBe('low');
    expect(d.perDay).toBeCloseTo(4, 5);
  });
  it('reaches high confidence with 14+ days and 7+ sales days', () => {
    const d = estimateDemand(sales(20, 6), '2026-10-28', null);
    expect(d.confidence).toBe('high');
    expect(d.perDay).toBeCloseTo(6, 5);
  });
  it('does not count days before the product was first stocked as zero-sales days', () => {
    const d = estimateDemand([{ date: '2026-10-27', packets: 8 }, { date: '2026-10-28', packets: 8 }], '2026-10-28', '2026-10-27');
    expect(d.perDay).toBeCloseTo(8, 5);
  });
});

describe('expiry-risk estimate', () => {
  const demand = (perDay: number | null, confidence: 'low' | 'high' = 'high') => ({ perDay, observedDays: 20, salesDays: 15, confidence, note: '' });
  it('20 packets expiring in 4 days: low risk at 8/day, partial loss at 2/day (the brief\'s example)', () => {
    const fast = estimateExpiryRisk([{ id: 'x', quantity: 20, daysLeft: 4 }], demand(8))[0];
    expect(fast.status).toBe('likely_to_sell');
    const slow = estimateExpiryRisk([{ id: 'x', quantity: 20, daysLeft: 4 }], demand(2))[0];
    expect(slow.status).toBe('partial_loss_risk');
    expect(slow.expectedUnsold).toBe(10);       // 5 selling days (today..expiry) x 2 = 10 sold
  });
  it('lets earlier-expiring batches sell first (FEFO) and charges the loss to the right batch', () => {
    const r = estimateExpiryRisk([{ id: 'A', quantity: 10, daysLeft: 1 }, { id: 'B', quantity: 30, daysLeft: 10 }], demand(3));
    expect(r.find((x) => x.id === 'A')).toMatchObject({ status: 'partial_loss_risk', expectedUnsold: 4 });
    expect(r.find((x) => x.id === 'B')).toMatchObject({ status: 'partial_loss_risk', expectedUnsold: 3 });
  });
  it('marks already expired stock separately and never as sellable', () => {
    const r = estimateExpiryRisk([{ id: 'old', quantity: 7, daysLeft: -2 }], demand(5));
    expect(r[0]).toMatchObject({ status: 'already_expired', expectedUnsold: 7 });
  });
  it('says it cannot estimate when there is no sales history, rather than guessing', () => {
    const r = estimateExpiryRisk([{ id: 'x', quantity: 5, daysLeft: 3 }], demand(null, 'low'))[0];
    expect(r).toMatchObject({ status: 'unknown', expectedUnsold: null, confidence: 'low' });
  });
  it('flags full-loss risk when nothing is expected to sell', () => {
    const r = estimateExpiryRisk([{ id: 'x', quantity: 4, daysLeft: 0 }], demand(0.1))[0];
    expect(r.status).toBe('full_loss_risk');
  });
});

import { buildExpiryRows, filterExpiryRows, emptyExpiryFilters, summarize } from '../src/domain/expiryView';
import type { LedgerRow } from '../src/domain/ledger';

describe('expiry management rows', () => {
  const L = (o: Partial<LedgerRow>): LedgerRow => ({
    batch_id: 'b', product_id: 'p1', product_code: '000001', product_name: 'Beef', barcode: null, category: 'uncooked',
    supplier_id: 's1', supplier_name: 'S1', storage_condition: 'chilled', supplier_batch_number: null,
    delivery_date: '2026-10-20', production_date: null, printed_expiry_date: '2026-11-05', quantity_received: 20,
    quantity_remaining: 20, batch_status: 'in_date', days_to_expiry: 8, eligible_for_sale: true,
    safety_status: 'ok', safety_note: null, sellable_quantity: 20, effective_expiry: '2026-11-05', ...o
  });
  const today = '2026-10-28';
  const sales = { p1: Array.from({ length: 14 }, (_, i) => ({ date: new Date(Date.parse('2026-10-28T00:00:00Z') - i * 86_400_000).toISOString().slice(0, 10), packets: 2 })) };

  it('categorises by days left and keeps expired stock out of the sellable estimate', () => {
    const { rows } = buildExpiryRows([
      L({ batch_id: 'old', printed_expiry_date: '2026-10-25', effective_expiry: '2026-10-25', batch_status: 'expired', eligible_for_sale: false }),
      L({ batch_id: 'soon', printed_expiry_date: '2026-10-30', effective_expiry: '2026-10-30' }),
      L({ batch_id: 'later', printed_expiry_date: '2026-11-25', effective_expiry: '2026-11-25' })
    ], sales, { critical: 2, high: 5, moderate: 7 }, today);
    expect(rows.map((r) => [r.batchId, r.category])).toEqual([['old', 'expired'], ['soon', 'critical'], ['later', 'normal']]);
    expect(rows[0].risk?.status).toBe('already_expired');
  });
  it('estimates sell-through with demand history and labels thin history as low confidence', () => {
    const slow = buildExpiryRows([L({ batch_id: 'soon', printed_expiry_date: '2026-10-31', effective_expiry: '2026-10-31' })],
      { p1: [{ date: '2026-10-28', packets: 1 }] }, { critical: 2, high: 5, moderate: 7 }, today).rows[0];
    expect(slow.risk?.confidence).toBe('low');
    const known = buildExpiryRows([L({ batch_id: 'soon', printed_expiry_date: '2026-10-31', effective_expiry: '2026-10-31' })],
      sales, { critical: 2, high: 5, moderate: 7 }, today).rows[0];
    expect(known.risk?.status).toBe('partial_loss_risk');   // 20 packets, 4 selling days at 2/day
  });
  it('does not estimate sell-through for in-date stock that is quarantined or on hold', () => {
    const r = buildExpiryRows([L({ batch_id: 'q', batch_status: 'quarantined', eligible_for_sale: false, sellable_quantity: 0 })], sales, { critical: 2, high: 5, moderate: 7 }, today).rows[0];
    expect(r.risk).toBeNull();
  });
  it('filters by expiry category and summarises counts', () => {
    const { rows } = buildExpiryRows([L({ batch_id: 'a', effective_expiry: '2026-10-29', printed_expiry_date: '2026-10-29' }), L({ batch_id: 'b' })],
      sales, { critical: 2, high: 5, moderate: 7 }, today);
    expect(filterExpiryRows(rows, { ...emptyExpiryFilters, expiryCategory: 'critical' }).map((r) => r.batchId)).toEqual(['a']);
    expect(summarize(rows).critical).toBe(1);
  });
});
