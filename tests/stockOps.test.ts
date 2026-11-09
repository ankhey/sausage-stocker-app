import { describe, expect, it } from 'vitest';
import { can } from '../src/domain/permissions';
import { checkAdjustment, checkTransferLine, classifyMove, LocInfo } from '../src/domain/stockOps';

const chill: LocInfo = { id: 'c', name: 'Chiller', kind: 'chilled', saleable: true };
const freeze: LocInfo = { id: 'f', name: 'Freezer', kind: 'frozen', saleable: true };
const ret: LocInfo = { id: 'r', name: 'Return-processing freezer', kind: 'return_processing', saleable: false };
const line = (o = {}) => ({ positionKey: 'b|c', toLocationId: 'f', qty: '4', approvedUseBy: '', approvedSource: '', ...o });

describe('storage transfer rules', () => {
  it('classifies chilled to frozen without any status change', () => {
    const c = classifyMove(chill, freeze);
    expect(c).toMatchObject({ event: 'chilled_to_frozen', freeze: true, thaw: false, statusChange: false });
    expect(c.message).toMatch(/does NOT extend the printed expiry/);
  });
  it('classifies frozen to chilled as a thaw that needs an approved rule', () => {
    const c = classifyMove(freeze, chill);
    expect(c).toMatchObject({ event: 'frozen_to_chilled', thaw: true });
    expect(c.message).toMatch(/flagged for manual verification/);
  });
  it('treats the return-processing freezer as quarantine and releasing from it as a release', () => {
    expect(classifyMove(chill, ret)).toMatchObject({ event: 'quarantine', statusChange: true });
    expect(classifyMove(ret, freeze)).toMatchObject({ event: 'release', statusChange: true });
    expect(classifyMove(ret, chill).thaw).toBe(true);
  });
  it('validates a transfer line', () => {
    const ok = checkTransferLine(line(), { available: 10, from: chill, to: freeze, canStatusChange: false });
    expect(ok).toEqual([]);
    expect(checkTransferLine(line({ qty: '11' }), { available: 10, from: chill, to: freeze, canStatusChange: false }).join()).toMatch(/Only 10/);
    expect(checkTransferLine(line(), { available: 10, from: chill, to: chill, canStatusChange: false }).join()).toMatch(/different/);
    expect(checkTransferLine(line({ approvedUseBy: '2026-11-03' }), { available: 10, from: freeze, to: chill, canStatusChange: false }).join()).toMatch(/together/);
  });
  it('requires an owner/admin for status-changing moves', () => {
    expect(checkTransferLine(line(), { available: 10, from: chill, to: ret, canStatusChange: false }).join()).toMatch(/owner or admin/);
    expect(checkTransferLine(line(), { available: 10, from: chill, to: ret, canStatusChange: true })).toEqual([]);
  });
});

describe('inventory adjustments', () => {
  it('turns a physical count into a signed change with previous and new quantity', () => {
    expect(checkAdjustment('count', '7', 'physical_count', 10)).toEqual({ delta: -3, newQuantity: 7, errors: [] });
  });
  it('refuses no-change, negative results and bad input', () => {
    expect(checkAdjustment('count', '10', 'physical_count', 10).errors.join()).toMatch(/No change/);
    expect(checkAdjustment('change', '-11', 'missing', 10).errors.join()).toMatch(/negative/);
    expect(checkAdjustment('change', 'abc', 'missing', 10).errors.length).toBe(1);
  });
  it('forces damaged and wastage entries to reduce stock', () => {
    expect(checkAdjustment('change', '2', 'damaged', 10).errors.join()).toMatch(/must reduce/);
    expect(checkAdjustment('change', '-2', 'wastage', 10).errors).toEqual([]);
  });
});

describe('role permissions (UI mirror of the database rules)', () => {
  it('owner and admin can do everything stock-related; only the owner manages the team', () => {
    expect(can('admin', 'adjust') && can('admin', 'expiry_process') && can('admin', 'override_batch')).toBe(true);
    expect(can('admin', 'manage_team')).toBe(false);
    expect(can('owner', 'manage_team')).toBe(true);
  });
  it('inventory operators receive, transfer and record wastage but cannot adjust, release or process expiry', () => {
    expect(can('inventory_operator', 'receive') && can('inventory_operator', 'wastage') && can('inventory_operator', 'transfer')).toBe(true);
    expect(can('inventory_operator', 'adjust') || can('inventory_operator', 'transfer_status_change') || can('inventory_operator', 'expiry_process')).toBe(false);
  });
  it('sales operators can only sell and record customer returns', () => {
    expect(can('sales_operator', 'sell') && can('sales_operator', 'customer_return')).toBe(true);
    expect(can('sales_operator', 'receive') || can('sales_operator', 'override_batch') || can('sales_operator', 'wastage')).toBe(false);
  });
});
