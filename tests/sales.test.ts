import { describe, expect, it } from 'vitest';
import {
  applyAllocations, buildSalePayload, checkSaleRow, fefoAllocate, mergeSaleRows, newSaleRow, freshSaleDraft, Position, SaleRow
} from '../src/domain/sales';

const pos = (o: Partial<Position>): Position => ({
  batch_id: 'b', product_id: 'p1', location_id: 'chill', location_name: 'Chiller', supplier_name: 'S1',
  supplier_batch_number: null, delivery_date: '2026-10-20', received_at: '2026-10-20T08:00:00Z',
  printed_expiry_date: '2026-11-30', effective_expiry: '2026-11-30', quantity: 10, sale_eligible: true, ineligible_reason: null, ...o
});
// The example from the Level 2 brief: A (earliest) 12, B 20, C 15.
const stock = [
  pos({ batch_id: 'C', supplier_batch_number: 'C', effective_expiry: '2026-11-20', quantity: 15 }),
  pos({ batch_id: 'A', supplier_batch_number: 'A', effective_expiry: '2026-11-05', quantity: 12 }),
  pos({ batch_id: 'B', supplier_batch_number: 'B', effective_expiry: '2026-11-12', quantity: 20 })
];
const row = (o: Partial<SaleRow> = {}): SaleRow => ({ ...newSaleRow(), productId: 'p1', qty: '1', ...o });
const ctx = (positions: Position[], canOverride = false) => ({ product: { active: true }, positions, canOverride });

describe('FEFO allocation (client preview, mirrors the database function)', () => {
  it('sells 18 as 12 from A and 6 from B, leaving C untouched', () => {
    const r = fefoAllocate(stock, 'p1', 18);
    expect(r.allocations.map((a) => [a.batchNumber, a.quantity])).toEqual([['A', 12], ['B', 6]]);
    expect(r.shortfall).toBe(0);
  });
  it('uses the earlier-received batch when two batches share an expiry date', () => {
    const tie = [
      pos({ batch_id: 'late', effective_expiry: '2026-11-10', delivery_date: '2026-10-25', received_at: '2026-10-25T08:00:00Z' }),
      pos({ batch_id: 'early', effective_expiry: '2026-11-10', delivery_date: '2026-10-21', received_at: '2026-10-21T08:00:00Z' })
    ];
    expect(fefoAllocate(tie, 'p1', 3).allocations[0].batchId).toBe('early');
  });
  it('never allocates ineligible stock (expired, held, quarantined, unverified)', () => {
    const mixed = [pos({ batch_id: 'x', effective_expiry: '2026-10-01', sale_eligible: false, ineligible_reason: 'expired', quantity: 50 }), ...stock];
    const r = fefoAllocate(mixed, 'p1', 18);
    expect(r.allocations.some((a) => a.batchId === 'x')).toBe(false);
  });
  it('reports the shortfall instead of going negative', () => {
    const r = fefoAllocate(stock, 'p1', 60);
    expect(r.allocations.reduce((a, x) => a + x.quantity, 0)).toBe(47);
    expect(r.shortfall).toBe(13);
  });
  it('removes sold packets from local positions (used to keep offline stock figures honest)', () => {
    const after = applyAllocations(stock, fefoAllocate(stock, 'p1', 18).allocations);
    expect(after.find((p) => p.batch_id === 'A')).toBeUndefined();
    expect(after.find((p) => p.batch_id === 'B')?.quantity).toBe(14);
    expect(after.find((p) => p.batch_id === 'C')?.quantity).toBe(15);
  });
});

describe('sale row validation', () => {
  it('blocks an unknown product', () => {
    expect(checkSaleRow(row({ productId: null }), { ...ctx(stock), product: null }).errors.join()).toMatch(/not found/i);
  });
  it.each(['0', '-2', '1.5', 'abc', ''])('rejects quantity %j', (qty) => {
    expect(checkSaleRow(row({ qty }), ctx(stock)).errors.join()).toMatch(/number of packets/i);
  });
  it('blocks selling more than the sellable stock and says how much exists', () => {
    const c = checkSaleRow(row({ qty: '48' }), ctx(stock));
    expect(c.errors.join()).toMatch(/only 47/i);
  });
  it('blocks a sale when all stock is expired or quarantined and warns about it', () => {
    const dead = [pos({ batch_id: 'x', sale_eligible: false, ineligible_reason: 'expired', quantity: 9 })];
    const c = checkSaleRow(row({ qty: '1' }), ctx(dead));
    expect(c.errors.join()).toMatch(/no sellable stock/i);
    expect(c.warnings.join()).toMatch(/9 more packet/);
  });
  it('requires an owner/admin and a reason for a manual batch choice, and exact totals', () => {
    const manual = row({ qty: '5', manual: true, manualQty: { 'B|chill': '5' }, reason: '' });
    expect(checkSaleRow(manual, ctx(stock, false)).errors.join()).toMatch(/owner or admin/i);
    expect(checkSaleRow(manual, ctx(stock, true)).errors.join()).toMatch(/reason/i);
    const ok = checkSaleRow({ ...manual, reason: 'customer asked for fresher pack' }, ctx(stock, true));
    expect(ok.errors).toEqual([]);
    const off = checkSaleRow({ ...manual, reason: 'x', manualQty: { 'B|chill': '4' } }, ctx(stock, true));
    expect(off.errors.join()).toMatch(/add up to 4/);
  });
});

describe('building a multi-product sale', () => {
  it('merges repeated scans of the same product into one line', () => {
    const m = mergeSaleRows([row({ qty: '1' }), row({ productId: 'p2', qty: '2' }), row({ qty: '1' })]);
    expect(m.rows.map((r) => [r.productId, r.qty])).toEqual([['p1', '2'], ['p2', '2']]);
    expect(m.conflicts).toEqual([]);
  });
  it('does not silently merge a manual-batch row', () => {
    expect(mergeSaleRows([row({ manual: true }), row()]).conflicts).toEqual(['p1']);
  });
  it('builds one payload carrying every line, the idempotency key and overrides only where chosen', () => {
    const d = freshSaleDraft();
    const rows = [row({ qty: '3' }), row({ productId: 'p2', qty: '5', manual: true, reason: 'why', manualQty: { 'B|chill': '5' } })];
    const checks = [checkSaleRow(rows[0], ctx(stock, true)), checkSaleRow(rows[1], ctx([pos({ batch_id: 'B', product_id: 'p2', quantity: 9 })], true))];
    const p = buildSalePayload('shop', d, rows, checks, new Date('2026-10-25T10:00:00Z'));
    expect(p.p_items).toHaveLength(2);
    expect(p.p_items[0].overrides).toBeUndefined();
    expect(p.p_items[1]).toMatchObject({ quantity: 5, override_reason: 'why' });
    expect(p.p_idempotency_key).toBe(d.idempotencyKey);
    expect(p.p_occurred_at).toBe('2026-10-25T10:00:00.000Z');
  });
});
