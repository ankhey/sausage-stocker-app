export type ExpiryCategory = 'expired' | 'critical' | 'high' | 'moderate' | 'normal';
export interface Thresholds { critical: number; high: number; moderate: number }
export const DEFAULT_THRESHOLDS: Thresholds = { critical: 2, high: 5, moderate: 7 };

export const CATEGORY_LABEL: Record<ExpiryCategory, string> = {
  expired: 'Expired', critical: 'Critical', high: 'High risk', moderate: 'Moderate', normal: 'Normal'
};

/** daysLeft = days from today to the (effective) expiry date. 0 means it expires today and is still in date. */
export function expiryCategory(daysLeft: number, t: Thresholds): ExpiryCategory {
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= t.critical) return 'critical';
  if (daysLeft <= t.high) return 'high';
  if (daysLeft <= t.moderate) return 'moderate';
  return 'normal';
}

export function validateThresholds(t: Thresholds): string | null {
  for (const v of [t.critical, t.high, t.moderate]) {
    if (!Number.isInteger(v) || v < 0 || v > 90) return 'Thresholds must be whole numbers of days from 0 to 90.';
  }
  if (!(t.critical <= t.high && t.high <= t.moderate)) return 'Critical must be ≤ high risk, and high risk ≤ moderate.';
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Demand and expiry-risk ESTIMATES. These are projections from past sales, never confirmed outcomes.
export interface DailySale { date: string; packets: number }
export type Confidence = 'low' | 'medium' | 'high';
export interface DemandEstimate {
  perDay: number | null;        // null = no sales history at all
  observedDays: number;
  salesDays: number;
  confidence: Confidence;
  note: string;
}

const MS_DAY = 86_400_000;
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / MS_DAY);

/**
 * Average packets per day over the observation window. The window starts at the earlier of the product's first sale
 * and first stock receipt (but no earlier than `windowDays` ago), so days before the product existed are not counted
 * as zero-sales days.
 */
export function estimateDemand(sales: DailySale[], today: string, firstStockDate: string | null, windowDays = 28): DemandEstimate {
  const windowStart = new Date(Date.parse(`${today}T00:00:00Z`) - (windowDays - 1) * MS_DAY).toISOString().slice(0, 10);
  const inWindow = sales.filter((s) => s.date >= windowStart && s.date <= today && s.packets > 0);
  if (inWindow.length === 0) {
    return { perDay: null, observedDays: 0, salesDays: 0, confidence: 'low', note: 'No sales recorded for this product in the last 28 days.' };
  }
  const firstSale = inWindow.reduce((m, s) => (s.date < m ? s.date : m), inWindow[0].date);
  // The window starts at the earlier of the first sale and the first stock receipt, never before the 28-day window.
  const stockStart = firstStockDate ?? firstSale;
  let start = firstSale < stockStart ? firstSale : stockStart;
  if (start < windowStart) start = windowStart;
  const observedDays = Math.max(daysBetween(start, today) + 1, 1);
  const total = inWindow.reduce((a, s) => a + s.packets, 0);
  const salesDays = new Set(inWindow.map((s) => s.date)).size;
  const confidence: Confidence = observedDays < 7 || salesDays < 3 ? 'low' : observedDays < 14 || salesDays < 7 ? 'medium' : 'high';
  return {
    perDay: total / observedDays, observedDays, salesDays, confidence,
    note: confidence === 'low' ? 'Little sales history; treat as a rough guide only.' : 'Based on recent sales; demand can change.'
  };
}

export type RiskStatus = 'already_expired' | 'unknown' | 'likely_to_sell' | 'partial_loss_risk' | 'full_loss_risk';
export interface RiskBatch { id: string; quantity: number; daysLeft: number }
export interface RiskResult { id: string; status: RiskStatus; expectedUnsold: number | null; confidence: Confidence }

export const RISK_LABEL: Record<RiskStatus, string> = {
  already_expired: 'Already expired', unknown: 'Cannot estimate', likely_to_sell: 'Likely to sell in time',
  partial_loss_risk: 'At risk of partial loss', full_loss_risk: 'At risk of full loss'
};

/**
 * Day-by-day FEFO simulation for ONE product's sellable batches at a constant expected demand.
 * A batch can sell on every day up to and including its expiry date (daysLeft). Earlier-expiring batches sell first.
 */
export function estimateExpiryRisk(batches: RiskBatch[], demand: DemandEstimate): RiskResult[] {
  const results = new Map<string, RiskResult>();
  const live = batches.filter((b) => b.daysLeft >= 0 && b.quantity > 0);
  for (const b of batches) {
    if (b.quantity > 0 && b.daysLeft < 0) results.set(b.id, { id: b.id, status: 'already_expired', expectedUnsold: b.quantity, confidence: demand.confidence });
  }
  if (demand.perDay === null) {
    for (const b of live) results.set(b.id, { id: b.id, status: 'unknown', expectedUnsold: null, confidence: 'low' });
  } else {
    const rem = new Map(live.map((b) => [b.id, b.quantity]));
    const order = [...live].sort((a, b) => a.daysLeft - b.daysLeft);
    const horizon = order.length ? order[order.length - 1].daysLeft : -1;
    for (let day = 0; day <= horizon; day++) {
      let todayDemand = demand.perDay;
      for (const b of order) {
        if (todayDemand <= 0) break;
        if (b.daysLeft < day) continue;
        const take = Math.min(rem.get(b.id) as number, todayDemand);
        rem.set(b.id, (rem.get(b.id) as number) - take);
        todayDemand -= take;
      }
    }
    for (const b of live) {
      const unsold = Math.round((rem.get(b.id) as number) * 10) / 10;
      const status: RiskStatus = unsold < 0.5 ? 'likely_to_sell' : unsold >= b.quantity - 0.5 ? 'full_loss_risk' : 'partial_loss_risk';
      results.set(b.id, { id: b.id, status, expectedUnsold: unsold < 0.5 ? 0 : Math.round(unsold), confidence: demand.confidence });
    }
  }
  return batches.map((b) => results.get(b.id) as RiskResult).filter(Boolean);
}
