import { addDays } from './analytics';

/**
 * Supplier order windows. Days are numbered 0 = Sunday ... 6 = Saturday. A cutoff time that was never entered is
 * kept as null ("unknown") and is NEVER guessed. A missed cutoff moves the opportunity to the next valid one.
 */
export type ExceptionKind = 'unavailable' | 'extra' | 'cutoff_override' | 'confirmed';

export interface ScheduleRule {
  id: string; supplierId: string; orderDow: number; deliveryDow: number;
  type: 'regular' | 'occasional'; cutoffTime: string | null; active: boolean;
}
export interface ScheduleException {
  id?: string; supplierId: string; scheduleId: string | null; date: string;        // date = the ORDER date it applies to
  kind: ExceptionKind; deliveryDate: string | null; cutoffTime: string | null; note?: string | null;
}
export interface Opportunity {
  supplierId: string; scheduleId: string | null; orderDate: string; cutoff: string | null; cutoffUnknown: boolean;
  deliveryDate: string; type: 'regular' | 'occasional' | 'extra';
  needsConfirmation: boolean;       // occasional routes must be confirmed before they can be relied on
  confirmed: boolean; missed: boolean; label: string;
}

const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
export const normTime = (t: string | null | undefined) => (t ? t.slice(0, 5) : null);
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** First date strictly after the order date that falls on the delivery weekday (Sun->Tue = +2, Fri->Sat = +1). */
export function deliveryAfter(orderDate: string, deliveryDow: number): string {
  for (let i = 1; i <= 7; i++) { const d = addDays(orderDate, i); if (dow(d) === deliveryDow) return d; }
  return addDays(orderDate, 7);
}

export interface Now { date: string; time: string }

/**
 * Upcoming order opportunities for one supplier, soonest first. Today's window is dropped once its (known)
 * cutoff has passed, unless includeMissed is set. With an unknown cutoff, today's window is kept and flagged.
 */
export function upcomingOpportunities(
  rules: ScheduleRule[], exceptions: ScheduleException[], now: Now, opts: { count?: number; horizonDays?: number; includeMissed?: boolean } = {}
): Opportunity[] {
  const horizon = opts.horizonDays ?? 28;
  const out: Opportunity[] = [];
  for (let i = 0; i <= horizon; i++) {
    const date = addDays(now.date, i);
    const day = dow(date);
    const todays = exceptions.filter((e) => e.date === date);
    for (const r of rules.filter((x) => x.active && x.orderDow === day)) {
      const ex = todays.filter((e) => e.supplierId === r.supplierId && (e.scheduleId === null || e.scheduleId === r.id));
      if (ex.some((e) => e.kind === 'unavailable')) continue;
      const cutoff = normTime(ex.find((e) => e.kind === 'cutoff_override')?.cutoffTime ?? r.cutoffTime);
      const confirmed = ex.some((e) => e.kind === 'confirmed');
      const missed = i === 0 && cutoff !== null && now.time > cutoff;
      if (missed && !opts.includeMissed) continue;
      out.push({
        supplierId: r.supplierId, scheduleId: r.id, orderDate: date, cutoff, cutoffUnknown: cutoff === null,
        deliveryDate: deliveryAfter(date, r.deliveryDow), type: r.type, needsConfirmation: r.type === 'occasional', confirmed, missed,
        label: `Order ${DAY_NAMES[day]} → delivery ${DAY_NAMES[r.deliveryDow]}`
      });
    }
    for (const e of todays.filter((x) => x.kind === 'extra' && x.deliveryDate)) {
      const cutoff = normTime(e.cutoffTime);
      const missed = i === 0 && cutoff !== null && now.time > cutoff;
      if (missed && !opts.includeMissed) continue;
      out.push({
        supplierId: e.supplierId, scheduleId: null, orderDate: date, cutoff, cutoffUnknown: cutoff === null,
        deliveryDate: e.deliveryDate as string, type: 'extra', needsConfirmation: false, confirmed: true, missed,
        label: `Extra order ${DAY_NAMES[day]}${e.note ? ` (${e.note})` : ''}`
      });
    }
  }
  out.sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.deliveryDate.localeCompare(b.deliveryDate));
  return opts.count ? out.slice(0, opts.count) : out;
}

/** The first opportunity that can be relied on: regular, extra, or an occasional route that has been confirmed. */
export const nextReliable = (opps: Opportunity[]) => opps.find((o) => !o.missed && (!o.needsConfirmation || o.confirmed)) ?? null;
/** Windows whose cutoff passed earlier today, for "missed cutoff" alerts. */
export const missedToday = (rules: ScheduleRule[], exceptions: ScheduleException[], now: Now) =>
  upcomingOpportunities(rules, exceptions, now, { horizonDays: 0, includeMissed: true }).filter((o) => o.missed);

/** Validation for the exceptions form. Mirrors the database checks. */
export function validateException(e: { kind: ExceptionKind | ''; date: string; deliveryDate: string; cutoffTime: string }): string[] {
  const errors: string[] = [];
  if (!e.kind) errors.push('Choose what kind of exception this is.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) errors.push('Choose the order date it applies to.');
  if (e.kind === 'extra') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.deliveryDate)) errors.push('An extra order needs its expected delivery date.');
    else if (e.deliveryDate <= e.date) errors.push('The delivery date must be after the order date.');
  }
  if (e.cutoffTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(e.cutoffTime)) errors.push('Use HH:MM (24-hour) for the cutoff, or leave it blank if unknown.');
  if (e.kind === 'cutoff_override' && !e.cutoffTime) errors.push('A cutoff override needs the new cutoff time.');
  return errors;
}
