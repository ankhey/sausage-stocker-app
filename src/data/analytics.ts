import { supabase } from '../lib/supabase';
import { unwrap } from '../lib/errors';
import { fetchLedger } from './ledger';
import { listProducts } from './products';
import { listSuppliers } from './suppliers';
import type { NetDay, SaleFact } from '../domain/analytics';
import type { ReadinessStats } from '../domain/readiness';
import type { Product, Supplier } from '../types/db';

export interface AnalyticsData {
  facts: SaleFact[]; net: NetDay[]; returnedPackets: number; products: Product[]; suppliers: Supplier[];
  inStockProductIds: string[]; truncated: boolean;
}
const FACT_LIMIT = 20_000;

/** Completed sales (one row per batch allocation) for a date range, plus what is needed to interpret them. */
export async function loadAnalytics(from: string, to: string): Promise<AnalyticsData> {
  const [facts, net, returns, products, suppliers, ledger] = await Promise.all([
    supabase.from('sales_line_facts')
      .select('sale_date, product_id, category, storage_condition, supplier_id, supplier_name, quantity, unit_price, unit_cost')
      .gte('sale_date', from).lte('sale_date', to).order('sale_date').limit(FACT_LIMIT),
    supabase.from('product_daily_net_movement').select('product_id, day, net_sellable').limit(50_000),
    supabase.from('stock_returns').select('quantity').eq('kind', 'customer').gte('return_date', from).lte('return_date', to),
    listProducts(), listSuppliers(), fetchLedger()
  ]);
  const f = unwrap(facts) as SaleFact[];
  return {
    facts: f, net: unwrap(net) as NetDay[],
    returnedPackets: (unwrap(returns) as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0),
    products, suppliers,
    inStockProductIds: [...new Set(ledger.filter((r) => (r.sellable_quantity ?? r.quantity_remaining) > 0).map((r) => r.product_id))],
    truncated: f.length >= FACT_LIMIT
  };
}

/** Counts used by the data-readiness gate. Everything is read from existing tables. */
export async function loadReadinessStats(): Promise<ReadinessStats> {
  const head = (t: string) => supabase.from(t).select('id', { count: 'exact', head: true });
  const [prods, links, sales, items, priced, net, sup, sched, orders, batches] = await Promise.all([
    supabase.from('products').select('id, selling_price, active'),
    supabase.from('supplier_products').select('product_id, purchase_cost, active'),
    supabase.from('product_daily_sales').select('sale_date').limit(50_000),
    head('sales_transaction_items'),
    head('sales_transaction_items').not('unit_price', 'is', null),
    supabase.from('product_daily_net_movement').select('product_id', { count: 'exact', head: true }),
    supabase.from('suppliers').select('id').eq('active', true),
    supabase.from('supplier_schedules').select('supplier_id').eq('active', true),
    head('supplier_orders').not('actual_arrival_date', 'is', null),
    head('inventory_batches')
  ]);
  const p = unwrap(prods) as { id: string; selling_price: number | null; active: boolean }[];
  const l = (unwrap(links) as { product_id: string; purchase_cost: number | null; active: boolean }[]).filter((x) => x.active);
  const activeP = p.filter((x) => x.active);
  const price = new Map(activeP.map((x) => [x.id, x.selling_price]));
  const days = [...new Set((unwrap(sales) as { sale_date: string }[]).map((r) => r.sale_date))].sort();
  const today = new Date().toLocaleDateString('en-CA');
  const history = days.length ? Math.round((Date.parse(today) - Date.parse(days[0])) / 86_400_000) + 1 : 0;
  const supIds = (unwrap(sup) as { id: string }[]).map((s) => s.id);
  const scheduled = new Set((unwrap(sched) as { supplier_id: string }[]).map((s) => s.supplier_id));
  const bad = new Set(l.filter((x) => x.purchase_cost !== null && price.get(x.product_id) != null && x.purchase_cost >= (price.get(x.product_id) as number)).map((x) => x.product_id));
  return {
    activeProducts: activeP.length,
    productsWithSupplier: activeP.filter((x) => l.some((k) => k.product_id === x.id)).length,
    productsWithSellingPrice: activeP.filter((x) => x.selling_price !== null).length,
    supplierProducts: l.length, supplierProductsWithCost: l.filter((x) => x.purchase_cost !== null).length, inconsistentPrices: bad.size,
    batches: batches.count ?? 0, salesDays: days.length, historyDays: Math.max(history, 0),
    salesItems: items.count ?? 0, salesItemsWithPrice: priced.count ?? 0, movementProductDays: net.count ?? 0,
    activeSuppliers: supIds.length, suppliersWithSchedule: supIds.filter((id) => scheduled.has(id)).length,
    completedOrders: orders.count ?? 0
  };
}
