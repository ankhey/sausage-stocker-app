/**
 * Batch-level expiry simulation. Forecast demand is run against each real batch in FEFO order
 * (earliest effective expiry first, then earliest received). Expired, held, recalled, unverified and quarantined
 * stock is never counted as supply. Printed expiry dates are never changed.
 */
export type RiskClass = 'expired' | 'high_risk' | 'potential_partial' | 'likely_to_sell' | 'approaching' | 'normal';
export const RISK_CLASS_LABEL: Record<RiskClass, string> = {
  expired: 'Expired', high_risk: 'High expiry risk', potential_partial: 'Potential partial expiry',
  likely_to_sell: 'Likely to sell before expiry', approaching: 'Approaching expiry', normal: 'Normal'
};

export interface SimBatch { id: string; quantity: number; daysLeft: number; receivedDate: string; unitCost: number | null; storage?: 'chilled' | 'frozen' }
export interface RiskConfig { approachingDays: number; partialShare: number; highShare: number }
export const DEFAULT_RISK_CONFIG: RiskConfig = { approachingDays: 7, partialShare: 0.1, highShare: 0.5 };

export interface BatchRisk {
  id: string; riskClass: RiskClass;
  soldBeforeExpiry: number | null;
  expectedRemaining: number | null; bestCase: number | null; worstCase: number | null;   // packets left at expiry
  lossValue: number | null;                                                                // expected remaining x unit cost
  estimated: boolean;                                                                      // false when there is no forecast to simulate
}

const byFefo = (a: SimBatch, b: SimBatch) => a.daysLeft - b.daysLeft || a.receivedDate.localeCompare(b.receivedDate) || a.id.localeCompare(b.id);

/** One scenario: sell `demand[t]` packets on day t (0 = today's remaining demand) FEFO until each batch expires. */
function run(batches: SimBatch[], demand: number[]): Map<string, number> {
  const rem = new Map(batches.map((b) => [b.id, b.quantity]));
  const order = [...batches].sort(byFefo);
  const horizon = order.length ? order[order.length - 1].daysLeft : -1;
  for (let t = 0; t <= horizon; t++) {
    let d = demand.length === 0 ? 0 : t < demand.length ? demand[t] : demand[Math.max(demand.length - 7, 0) + ((t - demand.length) % Math.min(7, demand.length))];
    for (const b of order) {
      if (d <= 0) break;
      if (b.daysLeft < t) continue;
      const take = Math.min(rem.get(b.id) as number, d);
      rem.set(b.id, (rem.get(b.id) as number) - take);
      d -= take;
    }
  }
  return rem;
}

export function classify(b: SimBatch, remaining: number | null, cfg: RiskConfig): RiskClass {
  if (b.daysLeft < 0) return 'expired';
  const near = b.daysLeft <= cfg.approachingDays;
  if (remaining === null) return near ? 'approaching' : 'normal';
  const share = b.quantity > 0 ? remaining / b.quantity : 0;
  if (remaining >= 0.5 && share >= cfg.highShare) return 'high_risk';
  if (remaining >= 0.5 && share >= cfg.partialShare) return 'potential_partial';
  return near ? 'likely_to_sell' : 'normal';
}

/**
 * dailyDemand: expected demand per day for ONE product (index 0 = rest of today). low/high are the demand range.
 * Pass null when no forecast exists: batches are then classified by days left only and no loss is estimated.
 */
export function simulateBatches(
  batches: SimBatch[], demand: { expected: number[]; low: number[]; high: number[] } | null, cfg: RiskConfig = DEFAULT_RISK_CONFIG
): BatchRisk[] {
  const live = batches.filter((b) => b.quantity > 0 && b.daysLeft >= 0);
  const exp = demand ? run(live, demand.expected) : null;
  const best = demand ? run(live, demand.high) : null;     // high demand sells more, so less is left
  const worst = demand ? run(live, demand.low) : null;
  return batches.filter((b) => b.quantity > 0).map((b): BatchRisk => {
    if (b.daysLeft < 0) return { id: b.id, riskClass: 'expired', soldBeforeExpiry: 0, expectedRemaining: b.quantity, bestCase: b.quantity, worstCase: b.quantity,
      lossValue: b.unitCost === null ? null : b.quantity * b.unitCost, estimated: false };
    if (!exp) return { id: b.id, riskClass: classify(b, null, cfg), soldBeforeExpiry: null, expectedRemaining: null, bestCase: null, worstCase: null, lossValue: null, estimated: false };
    const r = Math.round((exp.get(b.id) as number) * 10) / 10;
    return {
      id: b.id, riskClass: classify(b, r, cfg), soldBeforeExpiry: Math.round((b.quantity - r) * 10) / 10, expectedRemaining: r,
      bestCase: Math.round((best?.get(b.id) as number) * 10) / 10, worstCase: Math.round((worst?.get(b.id) as number) * 10) / 10,
      lossValue: b.unitCost === null ? null : Math.round(r * b.unitCost * 100) / 100, estimated: true
    };
  });
}

/** Suggestions only. Never recommends selling expired stock or extending a printed expiry date. */
export function recommendations(risk: BatchRisk, b: Pick<SimBatch, 'storage' | 'daysLeft'>): string[] {
  if (risk.riskClass === 'expired') return ['Do not sell. Process it under Returns & Processing (expiry processing).'];
  if (risk.riskClass !== 'high_risk' && risk.riskClass !== 'potential_partial') return [];
  const out = ['Keep this batch first in FEFO sales.', 'Reduce or skip the next order for this product.', 'Review order quantities with the supplier.',
    'Consider an authorised promotion before the printed expiry date.'];
  if (b.storage === 'chilled') out.push('Freezing may be considered only where the manufacturer\'s handling instructions allow it. The printed expiry date is not extended.');
  return out;
}
