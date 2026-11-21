import type { MemberRole } from '../types/db';
import type { ProductPlan } from './purchasing';

/**
 * Proposed LPO rules shared by the screens. The database functions enforce the same transitions and roles; this only
 * decides which buttons to show and validates input early. A proposed LPO is an INTERNAL document: approving it does not
 * mean an official organisational LPO exists, and nothing here sends an order to a supplier.
 */
export type LpoStatus = 'draft' | 'pending' | 'verified' | 'approved' | 'official_recorded' | 'partially_received' | 'fully_received' | 'cancelled';
export const LPO_STATUS_LABEL: Record<LpoStatus, string> = {
  draft: 'Draft', pending: 'Pending verification', verified: 'Verified', approved: 'Approved', official_recorded: 'Official LPO recorded',
  partially_received: 'Partially received', fully_received: 'Fully received', cancelled: 'Cancelled'
};
export const LPO_STATUS_CHIP: Record<LpoStatus, string> = {
  draft: 's-unknown', pending: 's-expiring_soon', verified: 's-moderate', approved: 's-in_date', official_recorded: 's-in_date',
  partially_received: 's-high', fully_received: 's-in_date', cancelled: 's-expired'
};

export interface Transition { to: LpoStatus; label: string; needsNote: boolean; ownerOnly: boolean; tone: 'primary' | 'danger' | '' }
const cancel = (ownerOnly = false, label = 'Cancel'): Transition => ({ to: 'cancelled', label, needsNote: true, ownerOnly, tone: 'danger' });
const TRANSITIONS: Record<LpoStatus, Transition[]> = {
  draft: [{ to: 'pending', label: 'Submit for verification', needsNote: false, ownerOnly: false, tone: 'primary' }, cancel()],
  pending: [{ to: 'verified', label: 'Verify', needsNote: false, ownerOnly: false, tone: 'primary' },
    { to: 'draft', label: 'Return for changes', needsNote: true, ownerOnly: false, tone: '' }, cancel()],
  verified: [{ to: 'approved', label: 'Approve', needsNote: false, ownerOnly: true, tone: 'primary' },
    { to: 'draft', label: 'Return for changes', needsNote: true, ownerOnly: false, tone: '' }, cancel()],
  approved: [cancel()],
  official_recorded: [cancel(true, 'Cancel LPO')],
  partially_received: [], fully_received: [], cancelled: []
};
/** Buttons offered to a role. Verification needs owner/admin; approval and cancelling a recorded LPO need the owner. */
export function availableTransitions(status: LpoStatus, role: MemberRole | null): Transition[] {
  if (role !== 'owner' && role !== 'admin') return [];
  return TRANSITIONS[status].filter((t) => !t.ownerOnly || role === 'owner');
}
export const canEditDraft = (s: LpoStatus) => s === 'draft';
export const canAmend = (s: LpoStatus) => s === 'pending' || s === 'verified' || s === 'approved';
export const canRecordOfficial = (s: LpoStatus) => s === 'approved';

export interface LineInput { productId: string; quantity: number; unitPrice: number | null }
const round2 = (n: number) => Math.round(n * 100) / 100;
export const lineTotal = (l: LineInput) => (l.unitPrice === null ? null : round2(l.quantity * l.unitPrice));

export function lpoTotals(lines: LineInput[], otherCharges: number) {
  const subtotal = round2(lines.reduce((a, l) => a + (lineTotal(l) ?? 0), 0));
  return { subtotal, grandTotal: round2(subtotal + otherCharges), unpriced: lines.filter((l) => l.unitPrice === null).length, packets: lines.reduce((a, l) => a + l.quantity, 0) };
}

export function validateLines(lines: LineInput[]): string[] {
  const errors: string[] = [];
  if (lines.length === 0) errors.push('Add at least one product.');
  const seen = new Set<string>();
  for (const l of lines) {
    if (!Number.isInteger(l.quantity) || l.quantity < 1) errors.push('Every quantity must be a whole number of packets, 1 or more.');
    if (l.unitPrice !== null && (!Number.isFinite(l.unitPrice) || l.unitPrice < 0)) errors.push('Unit prices must be 0 or more.');
    if (seen.has(l.productId)) errors.push('A product appears twice; combine the quantities.');
    seen.add(l.productId);
  }
  return [...new Set(errors)];
}
/** Submitting needs every line priced, because the LPO total must be known. */
export function validateForSubmit(lines: LineInput[]): string[] {
  const errors = validateLines(lines);
  const missing = lines.filter((l) => l.unitPrice === null).length;
  if (missing > 0) errors.push(`${missing} line(s) have no unit price. Enter every price before submitting.`);
  return errors;
}

export interface PlannedLpo {
  supplierId: string; supplierName: string; orderDate: string; expectedDelivery: string;
  lines: { productId: string; name: string; quantity: number; unitPrice: number | null; justification: string }[];
}
/** One proposed LPO per recommended supplier, built only from the planner's recommended orders (quantity > 0). */
export function lposFromPlans(plans: ProductPlan[]): PlannedLpo[] {
  const by = new Map<string, PlannedLpo>();
  for (const p of plans) {
    const r = p.recommended;
    if (p.status !== 'order' || !r || r.quantity <= 0) continue;
    const cur = by.get(r.supplierId) ?? { supplierId: r.supplierId, supplierName: r.supplierName, orderDate: r.orderDate, expectedDelivery: r.deliveryDate, lines: [] };
    if (r.orderDate < cur.orderDate) { cur.orderDate = r.orderDate; cur.expectedDelivery = r.deliveryDate; }
    cur.lines.push({ productId: p.productId, name: p.productName, quantity: r.quantity, unitPrice: r.unitCost, justification: p.reasons.slice(0, 2).join(' ').slice(0, 300) });
    by.set(r.supplierId, cur);
  }
  return [...by.values()].sort((a, b) => a.supplierName.localeCompare(b.supplierName));
}

/** Official LPO lines may not exceed what was approved, and every line needs a price. */
export function checkOfficialLines(approved: { productId: string; quantity: number }[], official: { productId: string; quantity: string; unitPrice: string }[]): string[] {
  const errors: string[] = [];
  if (official.length === 0) errors.push('The official LPO needs at least one line.');
  for (const o of official) {
    const a = approved.find((x) => x.productId === o.productId);
    if (!a) { errors.push('A product on the official LPO is not on the approved proposal.'); continue; }
    if (!/^\d+$/.test(o.quantity) || Number(o.quantity) < 1) errors.push('Official quantities must be whole numbers, 1 or more.');
    else if (Number(o.quantity) > a.quantity) errors.push(`An official quantity is above the approved ${a.quantity}. Amend the proposal first.`);
    if (o.unitPrice.trim() === '' || !Number.isFinite(Number(o.unitPrice)) || Number(o.unitPrice) < 0) errors.push('Every official line needs a unit price.');
  }
  return [...new Set(errors)];
}
/** The stated total on the official document may include things this system does not know (such as tax); a difference is flagged, not blocked. */
export function officialTotalCheck(lines: { quantity: number; unitPrice: number }[], otherCharges: number, stated: number) {
  const computed = round2(lines.reduce((a, l) => a + l.quantity * l.unitPrice, 0) + otherCharges);
  return { computed, difference: round2(stated - computed), mismatch: Math.abs(stated - computed) > 0.01 };
}
