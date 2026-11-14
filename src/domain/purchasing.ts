import { Confidence, daysBetween } from './expiry';

/**
 * Purchasing recommendations by batch-level daily simulation (decision support only: nothing here places an order).
 * For one product and one supplier option the engine (1) runs FEFO sales day by day against the batches really on
 * hand, (2) finds the packets needed to cover forecast demand plus a safety buffer until the next replenishment,
 * (3) applies minimum-order and pack-size constraints, and (4) cuts the quantity when the new batch itself would
 * be expected to expire unsold. Packets expected to expire before they are needed are never counted as supply.
 */
export interface Demand { expected: number[]; low: number[]; high: number[]; sigma: number; confidence: Confidence }
export interface StockBatch { id: string; quantity: number; daysLeft: number; receivedDate: string; unitCost: number | null }
export interface Incoming { arrivalDate: string; quantity: number; shelfLifeDays: number }   // CONFIRMED orders only

export interface SupplierOption {
  supplierId: string; supplierName: string; unitCost: number | null; moq: number | null; packMultiple: number | null;
  orderDate: string; deliveryDate: string; cutoff: string | null; cutoffUnknown: boolean; needsConfirmation: boolean; confirmed: boolean;
  nextDeliveryDate: string | null;           // delivery of the following opportunity; null = no fixed schedule
  delayBufferDays: number; leadConfidence: Confidence; needsDeliveryConfirmation: boolean;
  onTimeRate: number | null; shelfLifeDays: number; shelfLifeAssumed: boolean;
}
export interface PurchaseConfig { serviceZ: number; maxExpiryLossShare: number; reviewDays: number; defaultPenaltyShare: number; horizonCap: number }
export const DEFAULT_PURCHASE_CONFIG: PurchaseConfig = { serviceZ: 1.28, maxExpiryLossShare: 0.1, reviewDays: 7, defaultPenaltyShare: 0.25, horizonCap: 90 };

/** Working shelf-life references (NOT guarantees; the printed date on each delivery stays authoritative). Used only when
 *  a supplier has no delivery history for the product, and always flagged as an assumption. */
export const DEFAULT_SHELF_LIFE = { cooked: 28, uncooked: 10, frozen: 28 } as const;

const at = (a: number[], t: number) => (a.length === 0 ? 0 : t < a.length ? a[t] : a[Math.max(a.length - 7, 0) + ((t - a.length) % Math.min(7, a.length))]);
const sumRange = (xs: number[], from: number, to: number) => xs.slice(from, to).reduce((a, b) => a + b, 0);

interface Lot { id: string; qty: number; from: number; expiryDay: number; order: number }
function sim(lots: Lot[], demand: (t: number) => number, horizon: number) {
  const live = lots.map((l) => ({ ...l }));
  const unmet: number[] = [];
  for (let t = 0; t < horizon; t++) {
    let d = demand(t);
    const avail = live.filter((l) => l.qty > 0 && l.from <= t && l.expiryDay >= t).sort((a, b) => a.expiryDay - b.expiryDay || a.order - b.order);
    for (const l of avail) { if (d <= 0) break; const take = Math.min(l.qty, d); l.qty -= take; d -= take; }
    unmet.push(Math.max(d, 0));
  }
  return { unmet, left: new Map(live.map((l) => [l.id, l.qty])) };
}

export interface OptionResult {
  supplierId: string; supplierName: string; orderDate: string; deliveryDate: string; cutoff: string | null; cutoffUnknown: boolean;
  needsConfirmation: boolean; confirmed: boolean; needsDeliveryConfirmation: boolean; leadConfidence: Confidence;
  quantity: number; rawNeed: number; limitedBy: 'none' | 'moq' | 'pack' | 'expiry' | 'expiry_veto';
  unitCost: number | null; orderValue: number | null; protectionDays: number;
  unmetBeforeDelivery: number; delayRiskUnmet: number; unmetAfterReceipt: number; unmetAfterReceiptHigh: number;
  expiryLossPackets: number; expiryLossLow: number; expiryLossValue: number | null; lossShare: number;
  shelfLifeDays: number; shelfLifeAssumed: boolean; onTimeRate: number | null;
  score: number | null; components: { premium: number; expiryLoss: number; lostSales: number; delayRisk: number } | null; excluded: 'needs_confirmation' | null;
}

export function evaluateOption(
  stock: StockBatch[], demand: Demand, opt: SupplierOption, today: string, incoming: Incoming[] = [], cfg: PurchaseConfig = DEFAULT_PURCHASE_CONFIG
): OptionResult {
  const dD = Math.max(daysBetween(today, opt.deliveryDate), 1);
  const dEnd = opt.nextDeliveryDate ? Math.max(daysBetween(today, opt.nextDeliveryDate), dD + 1) : dD + cfg.reviewDays;
  const protectionDays = dEnd - dD;
  const sorted = [...stock].filter((b) => b.quantity > 0 && b.daysLeft >= 0).sort((a, b) => a.receivedDate.localeCompare(b.receivedDate));
  const base: Lot[] = sorted.map((b, i) => ({ id: b.id, qty: b.quantity, from: 0, expiryDay: b.daysLeft, order: i }));
  incoming.forEach((x, i) => base.push({ id: `in${i}`, qty: x.quantity, from: Math.max(daysBetween(today, x.arrivalDate), 0), expiryDay: Math.max(daysBetween(today, x.arrivalDate), 0) + x.shelfLifeDays, order: 1000 + i }));
  const newExpiry = dD + opt.shelfLifeDays;
  const horizon = Math.min(cfg.horizonCap, Math.max(newExpiry, dEnd, ...base.map((l) => l.expiryDay)) + 1);
  const exp = (t: number) => at(demand.expected, t);

  // 1. packets needed to cover expected demand plus a safety buffer over the protection window
  const safety = cfg.serviceZ * demand.sigma * Math.sqrt(protectionDays);
  const need = sim(base, (t) => exp(t) + (t >= dD && t < dEnd ? safety / protectionDays : 0), horizon);
  const rawNeed = Math.ceil(sumRange(need.unmet, dD, dEnd) - 1e-6);

  // 2. minimum order, pack size, and the expiry limit on the new batch itself
  const step = opt.packMultiple && opt.packMultiple > 0 ? opt.packMultiple : 1;
  const moq = opt.moq && opt.moq > 0 ? opt.moq : 0;
  const newLot = (q: number): Lot => ({ id: 'new', qty: q, from: dD, expiryDay: newExpiry, order: 5000 });
  const lossShareAt = (q: number) => (sim([...base, newLot(q)], exp, horizon).left.get('new') as number) / q;
  let q = 0, limitedBy: OptionResult['limitedBy'] = 'none';
  if (rawNeed > 0) {
    q = Math.max(rawNeed, moq);
    if (q > rawNeed) limitedBy = 'moq';
    const rounded = Math.ceil(q / step) * step;
    if (rounded !== q) { q = rounded; if (limitedBy === 'none') limitedBy = 'pack'; }
    if (lossShareAt(q) > cfg.maxExpiryLossShare) {
      let best = 0;
      for (let c = q - step; c >= Math.max(moq, step); c -= step) if (lossShareAt(c) <= cfg.maxExpiryLossShare) { best = c; break; }
      limitedBy = best > 0 ? 'expiry' : 'expiry_veto';
      q = best;
    }
  }

  // 3. risk after the proposed purchase, in three demand scenarios
  const lots = q > 0 ? [...base, newLot(q)] : base;
  const e = sim(lots, exp, horizon);
  const hi = sim(lots, (t) => at(demand.high, t), horizon);
  const lo = sim(lots, (t) => at(demand.low, t), horizon);
  const lateDay = dD + opt.delayBufferDays;
  const late = sim(q > 0 ? [...base, { ...newLot(q), from: lateDay }] : base, exp, horizon);
  const lossE = q > 0 ? (e.left.get('new') as number) : 0, lossLo = q > 0 ? (lo.left.get('new') as number) : 0;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return {
    supplierId: opt.supplierId, supplierName: opt.supplierName, orderDate: opt.orderDate, deliveryDate: opt.deliveryDate, cutoff: opt.cutoff, cutoffUnknown: opt.cutoffUnknown,
    needsConfirmation: opt.needsConfirmation, confirmed: opt.confirmed, needsDeliveryConfirmation: opt.needsDeliveryConfirmation, leadConfidence: opt.leadConfidence,
    quantity: q, rawNeed, limitedBy, unitCost: opt.unitCost, orderValue: opt.unitCost === null ? null : Math.round(q * opt.unitCost * 100) / 100, protectionDays,
    unmetBeforeDelivery: r1(sumRange(e.unmet, 0, dD)),
    delayRiskUnmet: opt.delayBufferDays > 0 ? r1(Math.max(sumRange(late.unmet, 0, lateDay) - sumRange(e.unmet, 0, lateDay), 0)) : 0,
    unmetAfterReceipt: r1(sumRange(e.unmet, dD, dEnd)), unmetAfterReceiptHigh: r1(sumRange(hi.unmet, dD, dEnd)),
    expiryLossPackets: r1(lossE), expiryLossLow: r1(lossLo), expiryLossValue: opt.unitCost === null ? null : Math.round(lossE * opt.unitCost * 100) / 100,
    lossShare: q > 0 ? Math.round((lossE / q) * 100) / 100 : 0, shelfLifeDays: opt.shelfLifeDays, shelfLifeAssumed: opt.shelfLifeAssumed, onTimeRate: opt.onTimeRate,
    score: null, components: null, excluded: opt.needsConfirmation && !opt.confirmed ? 'needs_confirmation' : null
  };
}

/**
 * Ranks eligible options by expected cost of the choice (lower is better), shown as four visible parts:
 *  price premium over the cheapest eligible supplier x quantity, expected expiry loss, expected lost sales, and
 *  delivery-delay risk (weighted by how often that supplier is late). The cheapest and the earliest are not chosen by default.
 */
export function compareOptions(results: OptionResult[], sellingPrice: number | null, cfg: PurchaseConfig = DEFAULT_PURCHASE_CONFIG): { ranked: OptionResult[]; excluded: OptionResult[]; penaltyPerPacket: number; penaltyAssumed: boolean } {
  const eligible = results.filter((r) => !r.excluded);
  const costs = eligible.map((r) => r.unitCost).filter((c): c is number => c !== null);
  const ref = costs.length ? Math.min(...costs) : 0;
  const margin = sellingPrice !== null && sellingPrice > ref ? sellingPrice - ref : null;
  const penaltyAssumed = margin === null;
  const penalty = margin ?? Math.max(ref * cfg.defaultPenaltyShare, 1);
  const scored = eligible.map((r) => {
    const premium = r.unitCost === null ? 0 : Math.max(r.unitCost - ref, 0) * r.quantity;
    const expiryLoss = r.expiryLossPackets * (r.unitCost ?? ref);
    const lostSales = (r.unmetBeforeDelivery + r.unmetAfterReceipt) * penalty;
    const delayRisk = r.delayRiskUnmet * (r.onTimeRate === null ? 0.5 : 1 - r.onTimeRate) * penalty;
    const components = { premium, expiryLoss, lostSales, delayRisk };
    return { ...r, components, score: Math.round((premium + expiryLoss + lostSales + delayRisk) * 100) / 100 };
  });
  scored.sort((a, b) => (a.score as number) - (b.score as number) || a.deliveryDate.localeCompare(b.deliveryDate) || (a.unitCost ?? 1e12) - (b.unitCost ?? 1e12));
  return { ranked: scored, excluded: results.filter((r) => r.excluded), penaltyPerPacket: penalty, penaltyAssumed };
}

/** Plain-language reasons, built only from the calculated components. */
export function explain(ranked: OptionResult[], penaltyAssumed: boolean): string[] {
  if (ranked.length === 0) return [];
  const w = ranked[0];
  const out: string[] = [];
  const fmt = (n: number) => (Math.round(n * 10) / 10).toString();
  out.push(`${w.supplierName}: order ${w.quantity} packet(s) on ${w.orderDate}, delivery ${w.deliveryDate}.`);
  if (w.limitedBy === 'moq') out.push(`Raised to the supplier's minimum order (needed ${w.rawNeed}).`);
  if (w.limitedBy === 'pack') out.push('Rounded up to the supplier\'s pack size.');
  if (w.limitedBy === 'expiry') out.push(`Reduced from ${w.rawNeed} so the new batch is not expected to expire unsold (shelf life ${w.shelfLifeDays} day(s)${w.shelfLifeAssumed ? ', assumed' : ''}).`);
  if (w.limitedBy === 'expiry_veto') out.push('No quantity is recommended: even the smallest order would be expected to expire unsold before it sells.');
  if (w.unmetBeforeDelivery > 0) out.push(`About ${fmt(w.unmetBeforeDelivery)} packet(s) of demand cannot be met before this delivery arrives: no order can fix that gap.`);
  for (const l of ranked.slice(1)) {
    const wc = w.components, lc = l.components;
    if (!wc || !lc) continue;
    const diffs = [
      { k: 'a higher price', v: lc.premium - wc.premium }, { k: 'expected expiry loss', v: lc.expiryLoss - wc.expiryLoss },
      { k: 'lost sales from a later or smaller delivery', v: lc.lostSales - wc.lostSales }, { k: 'delivery-delay risk', v: lc.delayRisk - wc.delayRisk }
    ].sort((a, b) => b.v - a.v);
    out.push(`${l.supplierName} ranks lower mainly because of ${diffs[0].v > 0 ? diffs[0].k : 'a marginally worse overall balance'} (cost score ${fmt(l.score as number)} vs ${fmt(w.score as number)}).`);
  }
  if (penaltyAssumed) out.push('Lost-sales value uses an assumed margin because the selling price or cost is not fully recorded.');
  return out;
}

export interface PlanInput {
  productId: string; productName: string; today: string; stock: StockBatch[]; demand: Demand | null;
  options: SupplierOption[]; sellingPrice: number | null; incoming?: Incoming[];
  notes?: string[];                  // facts found while building the options (e.g. a supplier with unknown lead time)
}
export interface ProductPlan {
  productId: string; productName: string;
  status: 'order' | 'no_order' | 'no_forecast' | 'no_supplier' | 'confirm_needed';
  urgency: 'today' | 'soon' | 'later' | 'none';
  recommended: OptionResult | null; ranked: OptionResult[]; excluded: OptionResult[]; reasons: string[]; confidence: Confidence; assumptions: string[];
}

export function planProduct(inp: PlanInput, cfg: PurchaseConfig = DEFAULT_PURCHASE_CONFIG): ProductPlan {
  const blank = { productId: inp.productId, productName: inp.productName, recommended: null, ranked: [], excluded: [], assumptions: [] as string[] };
  if (inp.options.length === 0) return { ...blank, status: 'no_supplier', urgency: 'none', reasons: ['No supplier option can be evaluated for this product.', ...(inp.notes ?? [])], confidence: 'low' };
  if (!inp.demand) return { ...blank, status: 'no_forecast', urgency: 'none', reasons: ['No forecast is available (no sales or stock history), so no quantity can be recommended. Order manually if needed.'], confidence: 'low' };
  const results = inp.options.map((o) => evaluateOption(inp.stock, inp.demand as Demand, o, inp.today, inp.incoming ?? [], cfg));
  const { ranked, excluded, penaltyAssumed } = compareOptions(results, inp.sellingPrice, cfg);
  const assumptions: string[] = [...(inp.notes ?? [])];
  if (ranked.some((r) => r.shelfLifeAssumed)) assumptions.push('Shelf life on arrival is a working reference (no delivery history for this supplier and product); the printed date decides.');
  if (ranked.some((r) => r.cutoffUnknown)) assumptions.push('An order cutoff time is not recorded; confirm it with the supplier.');
  if (ranked.some((r) => r.needsDeliveryConfirmation)) assumptions.push('Delivery timing is uncertain: confirm the expected delivery date with the supplier before relying on it.');
  if (penaltyAssumed) assumptions.push('Margin is not fully known, so the cost of lost sales is an assumption.');
  const confidence: Confidence = inp.demand.confidence === 'low' || ranked.some((r) => r.leadConfidence === 'low' && r.needsDeliveryConfirmation) ? 'low' : inp.demand.confidence;
  if (ranked.length === 0) return { ...blank, excluded, status: 'confirm_needed', urgency: 'none', reasons: ['Only occasional routes are available and none is confirmed. Confirm availability with the supplier first.'], confidence, assumptions };
  const best = ranked[0];
  const days = daysBetween(inp.today, best.orderDate);
  const reasons = explain(ranked, penaltyAssumed);
  if (best.quantity === 0 && best.limitedBy !== 'expiry_veto') reasons.unshift('No order needed: projected usable stock covers forecast demand plus the safety buffer until the next replenishment.');
  return { ...blank, ranked, excluded, recommended: best, status: best.quantity > 0 ? 'order' : 'no_order', urgency: best.quantity === 0 ? 'none' : days <= 0 ? 'today' : days <= 2 ? 'soon' : 'later', reasons, confidence, assumptions };
}
