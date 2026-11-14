import { Confidence, daysBetween } from './expiry';

/** What the shop's own records say about how a supplier actually delivers. Nothing here is a supplier's claim. */
export interface OrderRecord { supplierId: string; orderDate: string; promisedDate: string | null; arrivalDate: string | null }
export interface ShelfRecord { supplierId: string; deliveryDate: string; printedExpiry: string; productId?: string }

export interface Performance {
  supplierId: string; samples: number; avgLeadDays: number | null; p80LeadDays: number | null; maxLeadDays: number | null;
  promisedSamples: number; onTimeRate: number | null; delayedCount: number; avgDelayDays: number | null; p80DelayDays: number | null;
  avgShelfLifeOnReceipt: number | null; shelfSamples: number; confidence: Confidence;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
/** Nearest-rank percentile: the value at or below which p of the sorted samples fall. */
export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(Math.ceil(p * s.length) - 1, s.length - 1)];
}
const confidenceOf = (n: number): Confidence => (n < 5 ? 'low' : n < 10 ? 'medium' : 'high');

export function performanceOf(supplierId: string, orders: OrderRecord[], shelf: ShelfRecord[]): Performance {
  const done = orders.filter((o) => o.supplierId === supplierId && o.arrivalDate);
  const lead = done.map((o) => daysBetween(o.orderDate, o.arrivalDate as string)).filter((n) => n >= 0);
  const promised = done.filter((o) => o.promisedDate);
  const delays = promised.map((o) => Math.max(daysBetween(o.promisedDate as string, o.arrivalDate as string), 0));
  const life = shelf.filter((s) => s.supplierId === supplierId).map((s) => daysBetween(s.deliveryDate, s.printedExpiry)).filter((n) => n >= 0);
  const avg = mean(lead), life1 = mean(life), delay1 = mean(delays);
  return {
    supplierId, samples: lead.length, avgLeadDays: avg === null ? null : Math.round(avg * 10) / 10,
    p80LeadDays: percentile(lead, 0.8), maxLeadDays: lead.length ? Math.max(...lead) : null,
    promisedSamples: promised.length, onTimeRate: promised.length ? delays.filter((d) => d === 0).length / promised.length : null,
    delayedCount: delays.filter((d) => d > 0).length, avgDelayDays: delay1 === null ? null : Math.round(delay1 * 10) / 10, p80DelayDays: percentile(delays, 0.8),
    avgShelfLifeOnReceipt: life1 === null ? null : Math.round(life1 * 10) / 10, shelfSamples: life.length, confidence: confidenceOf(lead.length)
  };
}

export interface LeadTime {
  days: number | null;                 // conservative order-to-delivery days (null = cannot estimate)
  basis: 'schedule' | 'history' | 'unknown'; confidence: Confidence; delayBufferDays: number;
  needsDeliveryConfirmation: boolean; note: string;
}

/**
 * Scheduled suppliers keep their published lead time and add a delay buffer once there is enough history.
 * A supplier with no fixed schedule (Supplier 2) uses the 80th-percentile of real lead times, not the average,
 * and stays "unknown" until at least 3 real deliveries exist. Low-confidence results ask for a delivery confirmation.
 */
export function leadTimeFor(perf: Performance, scheduledLeadDays: number | null): LeadTime {
  if (scheduledLeadDays !== null) {
    const buffer = perf.promisedSamples >= 5 ? Math.ceil(perf.p80DelayDays ?? 0) : 0;
    return {
      days: scheduledLeadDays + buffer, basis: 'schedule', confidence: perf.promisedSamples >= 5 ? perf.confidence : 'low', delayBufferDays: buffer,
      needsDeliveryConfirmation: false,
      note: perf.promisedSamples >= 5 ? `Published schedule plus ${buffer} day(s) delay buffer from ${perf.promisedSamples} recorded deliveries.`
        : 'Published schedule only: no delivery history yet to test it against.'
    };
  }
  if (perf.samples >= 3 && perf.p80LeadDays !== null) {
    return {
      days: perf.p80LeadDays, basis: 'history', confidence: perf.confidence, delayBufferDays: 0, needsDeliveryConfirmation: perf.confidence === 'low',
      note: `80th-percentile of ${perf.samples} real lead time(s) (average ${perf.avgLeadDays} days). A conservative window, not the average.`
    };
  }
  return { days: null, basis: 'unknown', confidence: 'low', delayBufferDays: 0, needsDeliveryConfirmation: true,
    note: perf.samples === 0 ? 'No delivery history: lead time is unknown. Confirm the expected delivery date with the supplier.'
      : `Only ${perf.samples} recorded delivery(ies): not enough to estimate lead time. Confirm the expected delivery date.` };
}
