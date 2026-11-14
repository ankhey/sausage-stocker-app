import { supabase } from '../lib/supabase';
import { toAppError, unwrap } from '../lib/errors';
import { listProducts } from './products';
import { loadReadinessStats } from './analytics';
import { addDays, NetDay, stockoutDays } from '../domain/analytics';
import { accuracyTrend, AccuracyTrend, ErrorRow, ErrorSummary, FORECAST_VERSION, forecastProduct, ProductForecast, summarizeErrors } from '../domain/forecast';
import { assessReadiness, ConfidenceCap } from '../domain/readiness';
import type { Product } from '../types/db';

export interface ForecastData {
  today: string; timezone: string; products: Product[]; forecasts: ProductForecast[]; soldToday: Record<string, number>;
  cap: ConfidenceCap; capSummary: string; dataFrom: string; dataTo: string;
}

/** Runs the deterministic forecast for every active product from recorded sales and stock movements. */
export async function loadForecasts(shopId: string): Promise<ForecastData> {
  const shop = await supabase.from('shops').select('timezone').eq('id', shopId).single();
  if (shop.error) throw toAppError(shop.error);
  const timezone = (shop.data as { timezone: string }).timezone;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: timezone });
  const since = addDays(today, -90);
  const [products, sales, net, stats] = await Promise.all([
    listProducts(),
    supabase.from('product_daily_sales').select('product_id, sale_date, packets').gte('sale_date', since).limit(50_000),
    supabase.from('product_daily_net_movement').select('product_id, day, net_sellable').limit(50_000),
    loadReadinessStats()
  ]);
  const readiness = assessReadiness(stats);
  const salesRows = unwrap(sales) as { product_id: string; sale_date: string; packets: number }[];
  const netRows = unwrap(net) as NetDay[];
  const yesterday = addDays(today, -1);
  const out = stockoutDays(netRows, addDays(yesterday, -83), yesterday);

  const byProduct = new Map<string, Record<string, number>>();
  const soldToday: Record<string, number> = {};
  for (const r of salesRows) {
    (byProduct.get(r.product_id) ?? byProduct.set(r.product_id, {}).get(r.product_id) as Record<string, number>)[r.sale_date] = r.packets;
    if (r.sale_date === today) soldToday[r.product_id] = r.packets;
  }
  const firstMove = new Map<string, string>();
  for (const r of netRows) if (!firstMove.has(r.product_id) || r.day < (firstMove.get(r.product_id) as string)) firstMove.set(r.product_id, r.day);

  const active = products.filter((p) => p.active);
  const forecasts = active.map((p) => {
    const sold = byProduct.get(p.id) ?? {};
    const firstSale = Object.keys(sold).sort()[0] ?? null;
    const candidates = [firstMove.get(p.id), firstSale].filter(Boolean) as string[];
    return forecastProduct({
      productId: p.id, today, salesByDate: sold, firstActiveDate: candidates.length ? candidates.sort()[0] : null,
      censored: out.get(p.id) ?? new Set<string>(), readinessCap: readiness.forecastCap
    });
  });
  return { today, timezone, products: active, forecasts, soldToday, cap: readiness.forecastCap, capSummary: readiness.summary, dataFrom: addDays(yesterday, -83), dataTo: yesterday };
}

/** Stores the run so its accuracy can be measured later. Same idempotency key = stored once. */
export async function saveForecastRun(shopId: string, key: string, d: ForecastData) {
  const items = d.forecasts.filter((f) => f.method !== 'none').flatMap((f) => f.daily.slice(1).map((x) => ({
    product_id: f.productId, forecast_date: x.date, expected: round2(x.expected), low: round2(Math.min(x.low, x.expected)), high: round2(Math.max(x.high, x.expected)),
    method: f.method, confidence: f.confidence, observed_days: f.observedDays, censored_days: f.censoredDays
  })));
  if (items.length === 0) throw new Error('There is nothing to save: no product has enough history for a forecast.');
  const { data, error } = await supabase.rpc('save_forecast_run', {
    p_shop_id: shopId, p_idempotency_key: key, p_as_of: d.today, p_data_from: d.dataFrom, p_data_to: d.dataTo,
    p_calc_version: FORECAST_VERSION, p_cap: d.cap, p_notes: null, p_items: items
  });
  if (error) throw toAppError(error);
  return data as { duplicate: boolean; run_id: string; items?: number };
}
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface AccuracyData {
  overall: ErrorSummary | null; trend: AccuracyTrend; days: number;
  byProduct: { productId: string; summary: ErrorSummary; trend: AccuracyTrend }[];
}
/** Stored forecasts vs what actually sold, for days that have already passed. */
export async function loadForecastAccuracy(): Promise<AccuracyData> {
  const rows = unwrap(await supabase.from('forecast_vs_actual').select('product_id, forecast_date, expected, actual')
    .order('forecast_date', { ascending: false }).limit(5000)) as { product_id: string; forecast_date: string; expected: number; actual: number }[];
  const pairs: ErrorRow[] = rows.map((r) => ({ date: r.forecast_date, predicted: Number(r.expected), actual: r.actual }));
  const by = new Map<string, ErrorRow[]>();
  for (const r of rows) (by.get(r.product_id) ?? by.set(r.product_id, []).get(r.product_id) as ErrorRow[]).push({ date: r.forecast_date, predicted: Number(r.expected), actual: r.actual });
  return {
    overall: summarizeErrors(pairs), trend: accuracyTrend(pairs), days: new Set(rows.map((r) => r.forecast_date)).size,
    byProduct: [...by.entries()].map(([productId, list]) => ({ productId, summary: summarizeErrors(list) as ErrorSummary, trend: accuracyTrend(list) }))
      .sort((a, b) => b.summary.mae - a.summary.mae)
  };
}
