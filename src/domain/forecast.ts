import { addDays } from './analytics';
import { Confidence, daysBetween } from './expiry';
import type { ConfidenceCap } from './readiness';

/**
 * Deterministic, explainable demand forecasting for ONE product (no machine learning, no randomness).
 * Method is chosen from how much usable history exists:
 *   < 14 usable days  -> flat average ("baseline"), always low confidence
 *   14-27 days        -> weighted moving average of weekday-adjusted sales
 *   28+ days          -> exponential smoothing of weekday-adjusted sales (+ damped trend from 42+ days)
 * Stock-out days are removed from the estimate (they are not evidence of zero demand).
 */
export const FORECAST_VERSION = 'fc-1.0';
export type Method = 'none' | 'baseline' | 'weighted_ma' | 'ets_weekday';
export interface Obs { date: string; y: number }

const dowOf = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const clamp0 = (x: number) => Math.max(0, x);
const rank = { none: 0, low: 1, medium: 2, high: 3 } as const;
const Z80 = 1.2816;                                   // 80% interval

/** Weekday multipliers (average 1), shrunk toward 1 where a weekday has few observations. */
export function weekdayFactors(obs: Obs[]): number[] {
  const m = mean(obs.map((o) => o.y));
  if (m <= 0) return Array(7).fill(1);
  const sum = Array(7).fill(0), cnt = Array(7).fill(0);
  for (const o of obs) { const d = dowOf(o.date); sum[d] += o.y; cnt[d]++; }
  const f = sum.map((s, d) => (cnt[d] ? 1 + ((s / cnt[d]) / m - 1) * (cnt[d] / (cnt[d] + 2)) : 1));
  const avg = mean(f);
  return f.map((x) => Math.max(x / avg, 0.2));
}

const dampSum = (h: number, phi: number) => (phi * (1 - Math.pow(phi, h))) / (1 - phi);
function slope(ys: number[]): number {
  const n = ys.length, mx = (n - 1) / 2, my = mean(ys);
  let num = 0, den = 0;
  ys.forEach((y, i) => { num += (i - mx) * (y - my); den += (i - mx) ** 2; });
  return den === 0 ? 0 : num / den;
}

export interface Model { method: Exclude<Method, 'none'>; predict: (date: string, daysAfterLast: number) => number }
export function fitModel(obs: Obs[]): Model {
  const n = obs.length;
  if (n < 14) { const m = mean(obs.map((o) => o.y)); return { method: 'baseline', predict: () => m }; }
  const f = weekdayFactors(obs);
  const z = obs.map((o) => o.y / f[dowOf(o.date)]);
  if (n < 28) {
    let num = 0, den = 0;
    z.slice(-14).forEach((v, i) => { num += v * (i + 1); den += i + 1; });
    const level = num / den;
    return { method: 'weighted_ma', predict: (date) => clamp0(level * f[dowOf(date)]) };
  }
  let best = { level: 0, mae: Infinity };
  for (const alpha of [0.1, 0.2, 0.3, 0.5]) {
    let level = mean(z.slice(0, 7)), err = 0;
    for (let i = 7; i < z.length; i++) { err += Math.abs(z[i] - level); level = alpha * z[i] + (1 - alpha) * level; }
    const mae = err / (z.length - 7);
    if (mae < best.mae) best = { level, mae };
  }
  let trend = 0;
  if (n >= 42 && best.level > 0) { const s = slope(z.slice(-28)); if (Math.abs(s * 28) > 0.25 * best.level) trend = s; }
  return { method: 'ets_weekday', predict: (date, h) => clamp0((best.level + trend * dampSum(h, 0.9)) * f[dowOf(date)]) };
}

// ----- accuracy ------------------------------------------------------------------------------------
export interface ErrorRow { date: string; predicted: number; actual: number }
export interface ErrorSummary { n: number; mae: number; bias: number; wape: number | null; rmse: number; avgActual: number }

/** bias > 0 means the forecast was too high on average. WAPE is null when there were no actual sales (division by zero). */
export function summarizeErrors(rows: ErrorRow[]): ErrorSummary | null {
  if (rows.length === 0) return null;
  const abs = rows.reduce((a, r) => a + Math.abs(r.predicted - r.actual), 0);
  const act = rows.reduce((a, r) => a + r.actual, 0);
  return {
    n: rows.length, mae: abs / rows.length, bias: rows.reduce((a, r) => a + (r.predicted - r.actual), 0) / rows.length,
    wape: act > 0 ? abs / act : null, rmse: Math.sqrt(rows.reduce((a, r) => a + (r.predicted - r.actual) ** 2, 0) / rows.length), avgActual: act / rows.length
  };
}

export type AccuracyTrend = 'improving' | 'deteriorating' | 'steady' | 'insufficient';
/** Compares mean absolute error in the earlier and later half of the rows (needs at least 14 rows). */
export function accuracyTrend(rows: ErrorRow[]): AccuracyTrend {
  if (rows.length < 14) return 'insufficient';
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const half = Math.floor(sorted.length / 2);
  const a = summarizeErrors(sorted.slice(0, half)) as ErrorSummary, b = summarizeErrors(sorted.slice(half)) as ErrorSummary;
  if (a.mae === 0 && b.mae === 0) return 'steady';
  if (b.mae <= a.mae * 0.85) return 'improving';
  if (b.mae >= a.mae * 1.15) return 'deteriorating';
  return 'steady';
}

/** Rolling one-day-ahead backtest: each day is forecast using only the days before it. */
export function backtest(obs: Obs[], maxSteps = 28, minTrain = 14): ErrorRow[] {
  const rows: ErrorRow[] = [];
  for (let i = Math.max(minTrain, obs.length - maxSteps); i < obs.length; i++) {
    const train = obs.slice(0, i);
    const h = Math.max(daysBetween(train[train.length - 1].date, obs[i].date), 1);
    rows.push({ date: obs[i].date, predicted: fitModel(train).predict(obs[i].date, h), actual: obs[i].y });
  }
  return rows;
}

// ----- the forecast --------------------------------------------------------------------------------
export interface DemandInput {
  productId: string;
  today: string;                              // shop-local date
  salesByDate: Record<string, number>;        // packets sold per date (dates with no sale may be absent)
  firstActiveDate: string | null;             // first stock movement or first sale
  censored: Set<string>;                      // days that ended with no stock on hand
  readinessCap: ConfidenceCap;
}
export interface Range { expected: number; low: number; high: number }
export interface ProductForecast {
  productId: string; method: Method; confidence: Confidence; observedDays: number; censoredDays: number; avgPerDay: number;
  daily: { date: string; expected: number; low: number; high: number }[];     // index 0 = today, 1 = tomorrow ...
  tomorrow: Range; next3: Range; next7: Range; next14: Range; next28: Range | null;
  backtest: ErrorSummary | null; accuracyTrend: AccuracyTrend; sigma: number; notes: string[]; calcVersion: string;
}

const WINDOW = 84;
const zero: Range = { expected: 0, low: 0, high: 0 };

export function forecastProduct(inp: DemandInput): ProductForecast {
  const asOf = addDays(inp.today, -1);                                   // today is incomplete, so history ends yesterday
  const windowStart = addDays(asOf, -(WINDOW - 1));
  const start = inp.firstActiveDate && inp.firstActiveDate > windowStart ? inp.firstActiveDate : windowStart;
  const obs: Obs[] = [];
  let censoredDays = 0;
  if (inp.firstActiveDate && start <= asOf) {
    for (let d = start; d <= asOf; d = addDays(d, 1)) {
      if (inp.censored.has(d)) { censoredDays++; continue; }
      obs.push({ date: d, y: inp.salesByDate[d] ?? 0 });
    }
  }
  const n = obs.length;
  const notes: string[] = [];
  const base = { productId: inp.productId, observedDays: n, censoredDays, calcVersion: FORECAST_VERSION };

  if (n === 0) {
    return { ...base, method: 'none', confidence: 'low', avgPerDay: 0, daily: [], tomorrow: zero, next3: zero, next7: zero, next14: zero, next28: null,
      backtest: null, accuracyTrend: 'insufficient', sigma: 0, notes: ['No usable history: the product has no recorded stock or sales yet, so no forecast is produced.'] };
  }

  const model = fitModel(obs);
  const avg = mean(obs.map((o) => o.y));
  const bt = n >= 17 ? backtest(obs) : [];
  const summary = summarizeErrors(bt);
  const sigma = summary && summary.n >= 7 ? summary.rmse : Math.sqrt(Math.max(avg, 0.25));      // fallback: count-like noise
  const horizon = n >= 56 ? 28 : 14;

  const daily: ProductForecast['daily'] = [];
  for (let i = 0; i <= horizon; i++) {
    const date = addDays(inp.today, i);
    const expected = model.predict(date, i + 1);
    daily.push({ date, expected, low: clamp0(expected - Z80 * sigma), high: expected + Z80 * sigma });
  }
  const sum = (from: number, to: number): Range => {
    const days = daily.slice(from, to + 1);
    const e = days.reduce((a, d) => a + d.expected, 0), spread = Z80 * sigma * Math.sqrt(days.length);
    return { expected: e, low: clamp0(e - spread), high: e + spread };
  };

  let confidence: Confidence = n >= 14 ? 'medium' : 'low';
  if (n >= 56 && avg >= 1 && summary && summary.n >= 14 && summary.wape !== null && summary.wape <= 0.35) confidence = 'high';
  if (rank[confidence] > rank[inp.readinessCap]) confidence = inp.readinessCap === 'none' ? 'low' : inp.readinessCap;

  notes.push(model.method === 'baseline' ? `Only ${n} usable day(s) of history: a flat average is used (low confidence).`
    : model.method === 'weighted_ma' ? `Weighted moving average of weekday-adjusted sales over ${n} usable days.`
    : `Exponential smoothing with weekday factors over ${n} usable days.`);
  if (censoredDays > 0) notes.push(`${censoredDays} stock-out day(s) were excluded because sales on those days may understate demand.`);
  if (avg < 1) notes.push('Demand is under 1 packet a day, so percentage errors are not reliable; the range matters more than the point value.');
  if (!summary) notes.push('Too little history to measure forecast error yet; the range is a rough estimate.');

  return {
    ...base, method: model.method, confidence, avgPerDay: avg, daily,
    tomorrow: sum(1, 1), next3: sum(1, 3), next7: sum(1, 7), next14: sum(1, 14), next28: horizon >= 28 ? sum(1, 28) : null,
    backtest: summary, accuracyTrend: accuracyTrend(bt), sigma, notes
  };
}
