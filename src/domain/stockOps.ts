import { isIsoDate } from './receipt';

export type LocationKind = 'chilled' | 'frozen' | 'return_processing';
export interface LocInfo { id: string; name: string; kind: LocationKind; saleable: boolean }
export type MoveEvent = 'relocation' | 'chilled_to_frozen' | 'frozen_to_chilled' | 'quarantine' | 'release';

export interface MoveClass {
  event: MoveEvent; statusChange: boolean; thaw: boolean; freeze: boolean; message: string;
}

/** Same classification as the database function apply_stock_move(). */
export function classifyMove(from: LocInfo, to: LocInfo): MoveClass {
  const quarantine = from.saleable && !to.saleable;
  const release = !from.saleable && to.saleable;
  const thaw = from.kind !== 'chilled' && to.kind === 'chilled';
  const freeze = from.kind === 'chilled' && to.kind !== 'chilled';
  const event: MoveEvent = quarantine ? 'quarantine' : release ? 'release' : thaw ? 'frozen_to_chilled' : freeze ? 'chilled_to_frozen' : 'relocation';
  let message = 'Moves stock between locations. The printed expiry date is not changed.';
  if (quarantine) message = 'Moves stock into quarantine: it can no longer be sold. Needs an owner or admin.';
  if (release) message = 'Releases stock back to a saleable location. Needs an owner or admin and a reason.';
  if (thaw) message += ' Thawing: the printed expiry is NOT extended. Enter the approved use-by date and its source; without them the batch is flagged for manual verification and cannot be sold until verified.';
  else if (freeze) message += ' Freezing does NOT extend the printed expiry. You may record a manufacturer-approved frozen shelf life and its source for reference.';
  return { event, statusChange: quarantine || release, thaw, freeze, message };
}

export interface TransferLine {
  positionKey: string; toLocationId: string; qty: string; approvedUseBy: string; approvedSource: string;
}
export function checkTransferLine(
  l: TransferLine, ctx: { available: number | null; from: LocInfo | null; to: LocInfo | null; canStatusChange: boolean }
): string[] {
  const errors: string[] = [];
  if (!ctx.from) errors.push('Choose the batch and location to move from.');
  if (!ctx.to) errors.push('Choose the destination location.');
  if (ctx.from && ctx.to && ctx.from.id === ctx.to.id) errors.push('Source and destination must be different.');
  if (!/^\d+$/.test(l.qty.trim()) || Number(l.qty) < 1) errors.push('Quantity must be a whole number of packets, 1 or more.');
  else if (ctx.available !== null && Number(l.qty) > ctx.available) errors.push(`Only ${ctx.available} packets are held there.`);
  const hasDate = l.approvedUseBy.trim() !== '';
  const hasSource = l.approvedSource.trim() !== '';
  if (hasDate !== hasSource) errors.push('Give the approved use-by date and its source together, or leave both blank.');
  if (hasDate && !isIsoDate(l.approvedUseBy)) errors.push('Approved use-by date is not a valid date.');
  if (ctx.from && ctx.to) {
    const c = classifyMove(ctx.from, ctx.to);
    if (c.statusChange && !ctx.canStatusChange) errors.push('Moving stock into or out of quarantine needs an owner or admin.');
  }
  return errors;
}

export type AdjustReason = 'physical_count' | 'damaged' | 'missing' | 'wastage' | 'data_entry_correction' | 'supplier_short_delivery';
export const ADJUST_LABEL: Record<AdjustReason, string> = {
  physical_count: 'Physical stock count', damaged: 'Damaged packets', missing: 'Missing stock', wastage: 'Spillage or wastage',
  data_entry_correction: 'Data-entry correction', supplier_short_delivery: 'Supplier short-delivery correction'
};

export interface AdjustResult { delta: number | null; newQuantity: number | null; errors: string[] }
/** mode "count": value is the counted quantity. mode "change": value is a signed change (e.g. -3 or 2). */
export function checkAdjustment(mode: 'count' | 'change', value: string, reason: AdjustReason, previous: number): AdjustResult {
  const errors: string[] = [];
  const v = value.trim();
  if (mode === 'count' ? !/^\d+$/.test(v) : !/^[+-]?\d+$/.test(v)) {
    return { delta: null, newQuantity: null, errors: [mode === 'count' ? 'Enter the counted quantity (0 or more).' : 'Enter a whole number change, such as -3 or 2.'] };
  }
  const delta = mode === 'count' ? Number(v) - previous : Number(v);
  const newQuantity = previous + delta;
  if (delta === 0) errors.push('No change: the quantity already matches.');
  if (newQuantity < 0) errors.push(`This would make the balance negative (currently ${previous}).`);
  if ((reason === 'damaged' || reason === 'wastage') && delta > 0) errors.push('Damaged or wasted stock must reduce the quantity.');
  return { delta, newQuantity, errors };
}
