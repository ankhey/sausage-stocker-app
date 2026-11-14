import { supabase } from '../lib/supabase';
import { unwrap } from '../lib/errors';
import { fetchLedger } from './ledger';
import { loadForecasts, ForecastData } from './forecast';
import { addDays } from '../domain/analytics';
import { daysBetween } from '../domain/expiry';
import { DEFAULT_SHELF_LIFE, planProduct, ProductPlan, StockBatch, SupplierOption } from '../domain/purchasing';
import { Opportunity, ScheduleException, ScheduleRule, upcomingOpportunities } from '../domain/schedule';
import { leadTimeFor, LeadTime, OrderRecord, performanceOf, Performance, ShelfRecord } from '../domain/supplierPerformance';
import type { Supplier } from '../types/db';

export interface SupplierView { supplier: Supplier; rules: ScheduleRule[]; opportunities: Opportunity[]; performance: Performance; leadTime: LeadTime; scheduled: boolean }
export interface PlannerData { now: { date: string; time: string }; plans: ProductPlan[]; suppliers: SupplierView[]; forecast: ForecastData }

interface Row { [k: string]: any }   // rows from PostgREST: shapes are validated by the typed domain code below

/** Everything the planner needs, read from existing records. No quantity or date is invented here. */
export async function loadSupplierViews(now: { date: string; time: string }): Promise<{ suppliers: SupplierView[]; shelf: ShelfRecord[]; links: Row[] }> {
  const [sup, sched, exc, orders, batches, links] = await Promise.all([
    supabase.from('suppliers').select('*').eq('active', true).order('supplier_name'),
    supabase.from('supplier_schedules').select('*'),
    supabase.from('supplier_schedule_exceptions').select('*').gte('exception_date', now.date),
    supabase.from('supplier_orders').select('supplier_id, order_date, promised_delivery_date, actual_arrival_date').limit(5000),
    supabase.from('inventory_batches').select('supplier_id, product_id, delivery_date, printed_expiry_date').order('delivery_date', { ascending: false }).limit(5000),
    supabase.from('supplier_products').select('supplier_id, product_id, purchase_cost, min_order_quantity, pack_multiple, active')
  ]);
  const rules: ScheduleRule[] = (unwrap(sched) as Row[]).map((r) => ({
    id: r.id, supplierId: r.supplier_id, orderDow: r.order_day_of_week, deliveryDow: r.expected_delivery_day_of_week,
    type: r.schedule_type, cutoffTime: r.order_cutoff_time, active: r.active
  }));
  const exceptions: ScheduleException[] = (unwrap(exc) as Row[]).map((e) => ({
    id: e.id, supplierId: e.supplier_id, scheduleId: e.schedule_id, date: e.exception_date, kind: e.kind, deliveryDate: e.delivery_date, cutoffTime: e.cutoff_time, note: e.note
  }));
  const orderRecs: OrderRecord[] = (unwrap(orders) as Row[]).map((o) => ({ supplierId: o.supplier_id, orderDate: o.order_date, promisedDate: o.promised_delivery_date, arrivalDate: o.actual_arrival_date }));
  const shelf: ShelfRecord[] = (unwrap(batches) as Row[]).map((b) => ({ supplierId: b.supplier_id, deliveryDate: b.delivery_date, printedExpiry: b.printed_expiry_date, productId: b.product_id }));
  const suppliers = (unwrap(sup) as Supplier[]).map((supplier): SupplierView => {
    const r = rules.filter((x) => x.supplierId === supplier.id);
    const opps = upcomingOpportunities(r, exceptions.filter((e) => e.supplierId === supplier.id), now, { horizonDays: 28 });
    const perf = performanceOf(supplier.id, orderRecs, shelf);
    const first = opps.find((o) => !o.needsConfirmation || o.confirmed);
    return { supplier, rules: r, opportunities: opps, performance: perf, scheduled: r.some((x) => x.active),
      leadTime: leadTimeFor(perf, first ? daysBetween(first.orderDate, first.deliveryDate) : null) };
  });
  return { suppliers, shelf, links: unwrap(links) as Row[] };
}

export async function loadPlanner(shopId: string): Promise<PlannerData> {
  const forecast = await loadForecasts(shopId);
  const now = { date: forecast.today, time: new Date().toLocaleTimeString('en-GB', { timeZone: forecast.timezone, hour: '2-digit', minute: '2-digit' }) };
  const [{ suppliers, shelf, links }, ledger] = await Promise.all([loadSupplierViews(now), fetchLedger()]);
  const supplierById = new Map(suppliers.map((s) => [s.supplier.id, s]));
  const fc = new Map(forecast.forecasts.map((f) => [f.productId, f]));

  const plans = forecast.products.map((p): ProductPlan => {
    const notes: string[] = [];
    const options: SupplierOption[] = [];
    const sold = forecast.soldToday[p.id] ?? 0;
    const f = fc.get(p.id);
    const demand = f && f.method !== 'none' ? {
      expected: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.expected - sold) : x.expected)),
      low: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.low - sold) : x.low)),
      high: f.daily.map((x, i) => (i === 0 ? Math.max(0, x.high - sold) : x.high)), sigma: f.sigma, confidence: f.confidence
    } : null;
    const stock: StockBatch[] = ledger.filter((r) => r.product_id === p.id && r.eligible_for_sale && (r.sellable_quantity ?? 0) > 0 && r.days_to_expiry >= 0)
      .map((r) => ({ id: r.batch_id, quantity: r.sellable_quantity as number, daysLeft: r.days_to_expiry, receivedDate: r.delivery_date, unitCost: r.purchase_cost_per_packet ?? null }));

    for (const l of links.filter((x) => x.product_id === p.id && x.active)) {
      const sv = supplierById.get(l.supplier_id);
      if (!sv) continue;
      const own = shelf.filter((s) => s.supplierId === sv.supplier.id && s.productId === p.id)
        .map((s) => daysBetween(s.deliveryDate, s.printedExpiry)).filter((n) => n > 0);
      const assumedLife = p.default_storage_condition === 'frozen' ? DEFAULT_SHELF_LIFE.frozen : DEFAULT_SHELF_LIFE[p.category];
      const shelfLifeDays = own.length ? Math.floor(own.reduce((a, b) => a + b, 0) / own.length) : assumedLife;
      const common = {
        supplierId: sv.supplier.id, supplierName: sv.supplier.supplier_name, unitCost: l.purchase_cost ?? null, moq: l.min_order_quantity ?? null, packMultiple: l.pack_multiple ?? null,
        onTimeRate: sv.performance.onTimeRate, shelfLifeDays, shelfLifeAssumed: own.length === 0
      };
      const reliable = sv.opportunities.filter((o) => !o.missed && (!o.needsConfirmation || o.confirmed));
      if (sv.scheduled) {
        const picks = [reliable[0], sv.opportunities.find((o) => o.needsConfirmation && !o.confirmed && (!reliable[0] || o.orderDate <= reliable[0].orderDate))].filter(Boolean) as Opportunity[];
        for (const o of picks) {
          const lt = leadTimeFor(sv.performance, daysBetween(o.orderDate, o.deliveryDate));
          const following = reliable.find((x) => x.deliveryDate > o.deliveryDate);
          options.push({ ...common, orderDate: o.orderDate, deliveryDate: o.deliveryDate, cutoff: o.cutoff, cutoffUnknown: o.cutoffUnknown,
            needsConfirmation: o.needsConfirmation, confirmed: o.confirmed, nextDeliveryDate: following ? following.deliveryDate : null,
            delayBufferDays: lt.delayBufferDays, leadConfidence: lt.confidence, needsDeliveryConfirmation: lt.needsDeliveryConfirmation });
        }
        if (picks.length === 0) notes.push(`${sv.supplier.supplier_name} has no upcoming order window in the next 28 days.`);
      } else {
        const lt = sv.leadTime;
        if (lt.days === null) { notes.push(`${sv.supplier.supplier_name} has no fixed schedule and too little delivery history to estimate a lead time. Record order and arrival dates, or confirm an expected delivery date with the supplier.`); continue; }
        options.push({ ...common, orderDate: now.date, deliveryDate: addDays(now.date, Math.max(lt.days, 1)), cutoff: null, cutoffUnknown: true, needsConfirmation: false, confirmed: true,
          nextDeliveryDate: null, delayBufferDays: 0, leadConfidence: lt.confidence, needsDeliveryConfirmation: lt.needsDeliveryConfirmation });
      }
    }
    return planProduct({ productId: p.id, productName: p.product_name, today: now.date, stock, demand, options, sellingPrice: p.selling_price, notes });
  });
  return { now, plans, suppliers, forecast };
}

/** Supplier schedules, upcoming windows and delivery performance, as of "now" in the shop's time zone. */
export async function loadSupplierPerformance(shopId: string) {
  const shop = await supabase.from('shops').select('timezone').eq('id', shopId).single();
  const tz = (unwrap(shop) as { timezone: string }).timezone;
  const now = { date: new Date().toLocaleDateString('en-CA', { timeZone: tz }), time: new Date().toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }) };
  return { now, suppliers: (await loadSupplierViews(now)).suppliers };
}
