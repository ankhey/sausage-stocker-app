import { describe, expect, it } from 'vitest';
import {
  availableTransitions, canAmend, canEditDraft, canRecordOfficial, checkOfficialLines, lineTotal, lposFromPlans, lpoTotals,
  officialTotalCheck, validateForSubmit, validateLines
} from '../src/domain/lpo';
import { planProduct } from '../src/domain/purchasing';

const labels = (status: Parameters<typeof availableTransitions>[0], role: Parameters<typeof availableTransitions>[1]) => availableTransitions(status, role).map((t) => t.to);

describe('proposed LPO workflow and permissions', () => {
  it('lets owner and admin submit and verify, but only the owner approve', () => {
    expect(labels('draft', 'admin')).toEqual(['pending', 'cancelled']);
    expect(labels('pending', 'admin')).toEqual(['verified', 'draft', 'cancelled']);
    expect(labels('verified', 'admin')).toEqual(['draft', 'cancelled']);
    expect(labels('verified', 'owner')).toEqual(['approved', 'draft', 'cancelled']);
  });
  it('gives inventory and sales operators no workflow actions at all', () => {
    for (const s of ['draft', 'pending', 'verified', 'approved'] as const) {
      expect(labels(s, 'inventory_operator')).toEqual([]);
      expect(labels(s, 'sales_operator')).toEqual([]);
    }
    expect(labels('draft', null)).toEqual([]);
  });
  it('cannot skip steps: a draft cannot be approved and an approved LPO cannot go back to pending', () => {
    expect(labels('draft', 'owner')).not.toContain('approved');
    expect(labels('approved', 'owner')).toEqual(['cancelled']);
  });
  it('lets only the owner cancel an LPO that already has an official LPO recorded', () => {
    expect(labels('official_recorded', 'owner')).toEqual(['cancelled']);
    expect(labels('official_recorded', 'admin')).toEqual([]);
  });
  it('has no transitions out of the closed states', () => {
    for (const s of ['cancelled', 'fully_received', 'partially_received'] as const) expect(labels(s, 'owner')).toEqual([]);
  });
  it('requires a note when returning for changes or cancelling', () => {
    const t = availableTransitions('pending', 'owner');
    expect(t.find((x) => x.to === 'draft')!.needsNote).toBe(true);
    expect(t.find((x) => x.to === 'cancelled')!.needsNote).toBe(true);
    expect(t.find((x) => x.to === 'verified')!.needsNote).toBe(false);
  });
  it('allows editing only a draft, amending only submitted ones, and an official LPO only after approval', () => {
    expect([canEditDraft('draft'), canEditDraft('pending')]).toEqual([true, false]);
    expect(['pending', 'verified', 'approved'].every((s) => canAmend(s as never))).toBe(true);
    expect([canAmend('draft'), canAmend('official_recorded')]).toEqual([false, false]);
    expect([canRecordOfficial('approved'), canRecordOfficial('verified')]).toEqual([true, false]);
  });
});

describe('LPO lines and totals', () => {
  const lines = [{ productId: 'a', quantity: 10, unitPrice: 120.5 }, { productId: 'b', quantity: 4, unitPrice: 99.99 }];
  it('computes line totals, subtotal and grand total with other charges', () => {
    expect(lineTotal(lines[0])).toBe(1205);
    expect(lineTotal({ productId: 'x', quantity: 2, unitPrice: null })).toBeNull();
    expect(lpoTotals(lines, 50)).toMatchObject({ subtotal: 1604.96, grandTotal: 1654.96, unpriced: 0, packets: 14 });
  });
  it('counts unpriced lines instead of treating them as zero cost silently', () => {
    expect(lpoTotals([...lines, { productId: 'c', quantity: 1, unitPrice: null }], 0).unpriced).toBe(1);
  });
  it('rejects empty, fractional, zero-quantity, negative-price and duplicate lines', () => {
    expect(validateLines([])).toContain('Add at least one product.');
    expect(validateLines([{ productId: 'a', quantity: 0, unitPrice: 1 }]).join()).toMatch(/whole number/);
    expect(validateLines([{ productId: 'a', quantity: 1.5, unitPrice: 1 }]).join()).toMatch(/whole number/);
    expect(validateLines([{ productId: 'a', quantity: 1, unitPrice: -1 }]).join()).toMatch(/0 or more/);
    expect(validateLines([{ productId: 'a', quantity: 1, unitPrice: 1 }, { productId: 'a', quantity: 2, unitPrice: 1 }]).join()).toMatch(/twice/);
  });
  it('lets a draft be saved with a missing price but not submitted', () => {
    const draft = [{ productId: 'a', quantity: 3, unitPrice: null }];
    expect(validateLines(draft)).toEqual([]);
    expect(validateForSubmit(draft).join()).toMatch(/no unit price/);
    expect(validateForSubmit(lines)).toEqual([]);
  });
});

describe('generating proposed LPOs from the planner', () => {
  const today = '2026-11-02';
  const demand = { expected: Array(40).fill(10), low: Array(40).fill(5), high: Array(40).fill(15), sigma: 2, confidence: 'high' as const };
  const opt = (id: string, name: string, cost: number) => ({ supplierId: id, supplierName: name, unitCost: cost, moq: null, packMultiple: null, orderDate: today, deliveryDate: '2026-11-04', cutoff: '10:00', cutoffUnknown: false,
    needsConfirmation: false, confirmed: true, nextDeliveryDate: '2026-11-07', delayBufferDays: 0, leadConfidence: 'high' as const, needsDeliveryConfirmation: false, onTimeRate: 1, shelfLifeDays: 10, shelfLifeAssumed: false });
  const stock = [{ id: 's', quantity: 15, daysLeft: 10, receivedDate: '2026-10-25', unitCost: 100 }];
  const plan = (id: string, name: string, supplier: ReturnType<typeof opt>, st = stock) => planProduct({ productId: id, productName: name, today, stock: st, demand, options: [supplier], sellingPrice: 200 });

  it('groups recommended orders by supplier and carries quantity, price and the reasons', () => {
    const out = lposFromPlans([plan('p1', 'Beef', opt('s1', 'Supplier 1', 100)), plan('p2', 'Pork', opt('s1', 'Supplier 1', 90)), plan('p3', 'Chicken', opt('s3', 'Supplier 3', 80))]);
    expect(out.map((o) => [o.supplierName, o.lines.length])).toEqual([['Supplier 1', 2], ['Supplier 3', 1]]);
    expect(out[0].lines[0]).toMatchObject({ productId: 'p1', quantity: 35, unitPrice: 100 });
    expect(out[0].lines[0].justification.length).toBeGreaterThan(0);
    expect(out[0]).toMatchObject({ orderDate: today, expectedDelivery: '2026-11-04' });
  });
  it('leaves out products that need no order or cannot be planned', () => {
    const none = plan('p4', 'Plenty', opt('s1', 'Supplier 1', 100), [{ id: 'big', quantity: 500, daysLeft: 30, receivedDate: '2026-10-25', unitCost: 100 }]);
    const blind = planProduct({ productId: 'p5', productName: 'New', today, stock: [], demand: null, options: [opt('s1', 'Supplier 1', 100)], sellingPrice: null });
    expect(lposFromPlans([none, blind])).toEqual([]);
  });
});

describe('official LPO registration', () => {
  const approved = [{ productId: 'a', quantity: 20 }, { productId: 'b', quantity: 5 }];
  it('accepts official lines within the approved quantities', () => {
    expect(checkOfficialLines(approved, [{ productId: 'a', quantity: '20', unitPrice: '100' }, { productId: 'b', quantity: '3', unitPrice: '50.5' }])).toEqual([]);
  });
  it('refuses more than was approved, products that were not approved, and missing prices', () => {
    expect(checkOfficialLines(approved, [{ productId: 'a', quantity: '21', unitPrice: '100' }]).join()).toMatch(/above the approved 20/);
    expect(checkOfficialLines(approved, [{ productId: 'z', quantity: '1', unitPrice: '1' }]).join()).toMatch(/not on the approved/);
    expect(checkOfficialLines(approved, [{ productId: 'a', quantity: '1', unitPrice: '' }]).join()).toMatch(/unit price/);
    expect(checkOfficialLines(approved, [])).toContain('The official LPO needs at least one line.');
  });
  it('flags, but does not block, a stated total that differs from the lines (for example tax)', () => {
    const lines = [{ quantity: 10, unitPrice: 100 }];
    expect(officialTotalCheck(lines, 0, 1000)).toEqual({ computed: 1000, difference: 0, mismatch: false });
    expect(officialTotalCheck(lines, 50, 1210)).toMatchObject({ computed: 1050, difference: 160, mismatch: true });
  });
});
