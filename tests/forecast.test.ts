import { describe, expect, it } from 'vitest';
import { addDays } from '../src/domain/analytics';
import { accuracyTrend, backtest, fitModel, forecastProduct, summarizeErrors, weekdayFactors } from '../src/domain/forecast';
import { classify, DEFAULT_RISK_CONFIG, recommendations, simulateBatches } from '../src/domain/batchSim';

const TODAY = '2026-11-02';                       // a Monday
const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
/** n days of history ending yesterday; demand = fn(date) */
const history = (n: number, fn: (d: string) => number) => {
  const out: Record<string, number> = {};
  for (let i = n; i >= 1; i--) { const d = addDays(TODAY, -i); out[d] = fn(d); }
  return out;
};
const input = (n: number, fn: (d: string) => number, over = {}) => ({
  productId: 'p', today: TODAY, salesByDate: history(n, fn), firstActiveDate: addDays(TODAY, -n), censored: new Set<string>(), readinessCap: 'high' as const, ...over
});

describe('demand forecasting', () => {
  it('recovers a flat demand of 10 a day with tight ranges', () => {
    const f = forecastProduct(input(60, () => 10));
    expect(f.tomorrow.expected).toBeCloseTo(10, 0);
    expect(f.next7.expected).toBeCloseTo(70, 0);
    expect(f.next7.high - f.next7.low).toBeLessThan(5);
    expect(f.method).toBe('ets_weekday');
  });
  it('learns weekday patterns: Saturdays sell 20, other days 5', () => {
    const f = forecastProduct(input(70, (d) => (dow(d) === 6 ? 20 : 5)));
    const sat = f.daily.find((x) => dow(x.date) === 6)!, tue = f.daily.find((x) => dow(x.date) === 2)!;
    expect(sat.expected).toBeGreaterThan(14);
    expect(tue.expected).toBeLessThan(8);
    const factors = weekdayFactors(Object.entries(history(70, (d) => (dow(d) === 6 ? 20 : 5))).map(([date, y]) => ({ date, y })));
    expect(factors[6]).toBeGreaterThan(2);
  });
  it('picks the method from how much history exists', () => {
    expect(forecastProduct(input(5, () => 4)).method).toBe('baseline');
    expect(forecastProduct(input(20, () => 4)).method).toBe('weighted_ma');
    expect(forecastProduct(input(40, () => 4)).method).toBe('ets_weekday');
  });
  it('labels thin history low confidence but still produces a baseline, so a new product is not blocked', () => {
    const f = forecastProduct(input(5, () => 4));
    expect(f.confidence).toBe('low');
    expect(f.tomorrow.expected).toBeCloseTo(4, 5);
    expect(f.notes.join(' ')).toMatch(/flat average/);
  });
  it('produces no forecast and says why when there is no history', () => {
    const f = forecastProduct({ productId: 'p', today: TODAY, salesByDate: {}, firstActiveDate: null, censored: new Set(), readinessCap: 'high' });
    expect(f.method).toBe('none');
    expect(f.daily).toHaveLength(0);
    expect(f.notes[0]).toMatch(/No usable history/);
  });
  it('never exceeds the data-readiness confidence cap', () => {
    expect(forecastProduct(input(70, () => 10, { readinessCap: 'medium' })).confidence).toBe('medium');
    expect(forecastProduct(input(70, () => 10, { readinessCap: 'none' })).confidence).toBe('low');
  });
  it('does not treat stock-out days as zero demand', () => {
    const sales = history(30, (d) => (dow(d) === 0 ? 0 : 10));          // Sundays: no sales because stock ran out
    const sundays = new Set(Object.keys(sales).filter((d) => dow(d) === 0));
    const naive = forecastProduct({ ...input(30, () => 0), salesByDate: sales });
    const aware = forecastProduct({ ...input(30, () => 0), salesByDate: sales, censored: sundays });
    expect(aware.censoredDays).toBe(sundays.size);
    expect(aware.next7.expected).toBeGreaterThan(naive.next7.expected);
    expect(aware.notes.join(' ')).toMatch(/stock-out/);
  });
  it('flags low-volume products so percentage errors are not trusted', () => {
    expect(forecastProduct(input(30, (d) => (dow(d) === 3 ? 1 : 0))).notes.join(' ')).toMatch(/under 1 packet/);
  });
  it('keeps the forecast non-negative and the range ordered', () => {
    const f = forecastProduct(input(40, () => 0));
    for (const d of f.daily) { expect(d.expected >= 0 && d.low >= 0 && d.low <= d.expected && d.expected <= d.high).toBe(true); }
  });
  it('is reproducible: the same inputs give the same forecast', () => {
    const a = forecastProduct(input(50, (d) => 3 + (dow(d) % 3))), b = forecastProduct(input(50, (d) => 3 + (dow(d) % 3)));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('forecast accuracy', () => {
  it('computes MAE, bias and WAPE from known errors', () => {
    const s = summarizeErrors([{ date: 'a', predicted: 12, actual: 10 }, { date: 'b', predicted: 8, actual: 10 }, { date: 'c', predicted: 13, actual: 10 }])!;
    expect(s.mae).toBeCloseTo(7 / 3, 5);
    expect(s.bias).toBeCloseTo(1, 5);                 // over-forecast on average
    expect(s.wape).toBeCloseTo(7 / 30, 5);
  });
  it('returns no WAPE when nothing was sold instead of dividing by zero', () => {
    expect(summarizeErrors([{ date: 'a', predicted: 1, actual: 0 }])!.wape).toBeNull();
    expect(summarizeErrors([])).toBeNull();
  });
  it('reports whether accuracy is improving or deteriorating', () => {
    const mk = (errs: number[]) => errs.map((e, i) => ({ date: addDays('2026-10-01', i), predicted: 10 + e, actual: 10 }));
    expect(accuracyTrend(mk([4, 4, 4, 4, 4, 4, 4, 1, 1, 1, 1, 1, 1, 1]))).toBe('improving');
    expect(accuracyTrend(mk([1, 1, 1, 1, 1, 1, 1, 4, 4, 4, 4, 4, 4, 4]))).toBe('deteriorating');
    expect(accuracyTrend(mk([2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]))).toBe('steady');
    expect(accuracyTrend(mk([1, 2, 3]))).toBe('insufficient');
  });
  it('a rolling backtest only uses earlier days, so a flat series is forecast almost perfectly', () => {
    const obs = Object.entries(history(40, () => 6)).map(([date, y]) => ({ date, y }));
    const bt = backtest(obs);
    expect(bt.length).toBe(26);
    expect(summarizeErrors(bt)!.mae).toBeLessThan(0.01);
    expect(fitModel(obs).method).toBe('ets_weekday');
  });
});

describe('batch-level expiry simulation (FEFO in the future)', () => {
  const demand = (e: number) => ({ expected: Array(30).fill(e), low: Array(30).fill(e * 0.5), high: Array(30).fill(e * 1.5) });
  const batch = (id: string, quantity: number, daysLeft: number, extra = {}) => ({ id, quantity, daysLeft, receivedDate: '2026-10-20', unitCost: 100, ...extra });

  it('sells the earliest-expiring batch first and leaves the later one for later', () => {
    const r = simulateBatches([batch('B', 30, 10), batch('A', 10, 1)], demand(5));
    expect(r.find((x) => x.id === 'A')!.expectedRemaining).toBe(0);
    expect(r.find((x) => x.id === 'B')!.expectedRemaining).toBe(0);
  });
  it('charges the loss to the right batch (the brief\'s 20 packets in 4 days example)', () => {
    const slow = simulateBatches([batch('x', 20, 4)], demand(2))[0];
    expect(slow.expectedRemaining).toBe(10);
    expect(slow.riskClass).toBe('high_risk');
    expect(simulateBatches([batch('x', 20, 4)], demand(8))[0].riskClass).toBe('likely_to_sell');
  });
  it('breaks ties on expiry by earliest received', () => {
    const r = simulateBatches([batch('late', 10, 3, { receivedDate: '2026-10-25' }), batch('early', 10, 3, { receivedDate: '2026-10-20' })], demand(3));
    expect(r.find((x) => x.id === 'early')!.expectedRemaining).toBeLessThan(r.find((x) => x.id === 'late')!.expectedRemaining as number);
  });
  it('gives a range from low and high demand and a value at risk', () => {
    const r = simulateBatches([batch('x', 20, 4)], demand(2))[0];
    expect(r.bestCase!).toBeLessThan(r.expectedRemaining!);
    expect(r.worstCase!).toBeGreaterThan(r.expectedRemaining!);
    expect(r.lossValue).toBe(1000);                    // 10 packets x 100
    expect(simulateBatches([batch('x', 20, 4, { unitCost: null })], demand(2))[0].lossValue).toBeNull();
  });
  it('shows expired stock as expired with its full quantity, and never uses it as supply', () => {
    const r = simulateBatches([batch('old', 12, -3), batch('ok', 10, 5)], demand(2));
    expect(r.find((x) => x.id === 'old')).toMatchObject({ riskClass: 'expired', expectedRemaining: 12 });
    expect(r.find((x) => x.id === 'ok')!.expectedRemaining).toBe(0);   // demand is not absorbed by the expired batch
  });
  it('classifies by days left only (no invented loss) when there is no forecast', () => {
    const r = simulateBatches([batch('near', 10, 3), batch('far', 10, 30)], null);
    expect(r.map((x) => [x.riskClass, x.expectedRemaining, x.estimated])).toEqual([['approaching', null, false], ['normal', null, false]]);
  });
  it('uses configurable thresholds', () => {
    const b = batch('x', 10, 20);
    expect(classify(b, 3, DEFAULT_RISK_CONFIG)).toBe('potential_partial');
    expect(classify(b, 3, { ...DEFAULT_RISK_CONFIG, partialShare: 0.5, highShare: 0.9 })).toBe('normal');
  });
  it('recommends actions for risky batches but never selling expired stock or extending expiry', () => {
    const risk = simulateBatches([batch('x', 20, 4, { storage: 'chilled' })], demand(2))[0];
    const text = recommendations(risk, { storage: 'chilled', daysLeft: 4 }).join(' ');
    expect(text).toMatch(/promotion/);
    expect(text).toMatch(/not extended/);
    expect(recommendations({ ...risk, riskClass: 'expired' }, { storage: 'chilled', daysLeft: -1 }).join(' ')).toMatch(/Do not sell/);
    expect(recommendations({ ...risk, riskClass: 'normal' }, { storage: 'chilled', daysLeft: 20 })).toEqual([]);
  });
});
