import { beforeEach, describe, expect, it } from 'vitest';
import { retryPendingSales, submitSale, SaleDeps, SaleResult } from '../src/data/sales';
import { buildSalePayload, freshSaleDraft, newSaleRow } from '../src/domain/sales';
import { closeDb, listPendingSales, removePendingSale } from '../src/lib/idb';

const payload = (key?: string) => {
  const d = freshSaleDraft();
  const rows = [{ ...newSaleRow(), productId: 'p1', qty: '18' }, { ...newSaleRow(), productId: 'p2', qty: '2' }];
  const p = buildSalePayload('shop', d, rows, [{ errors: [], warnings: [], available: 99, unavailable: 0, allocations: [] }, { errors: [], warnings: [], available: 9, unavailable: 0, allocations: [] }]);
  return key ? { ...p, p_idempotency_key: key } : p;
};

/** Fake server with the same rules as record_sale: idempotent, refuses to oversell, all-or-nothing. */
function fakeServer(stock: Record<string, number>, failWith?: () => unknown) {
  const done = new Map<string, SaleResult>();
  const deps: SaleDeps = {
    isOnline: () => true,
    send: async (p) => {
      if (failWith) throw failWith();
      const hit = done.get(p.p_idempotency_key);
      if (hit) return { ...hit, duplicate: true };
      for (const it of p.p_items) if ((stock[it.product_id] ?? 0) < it.quantity) {
        throw { code: '22023', message: `line 1: insufficient sellable stock. Requested ${it.quantity}, available ${stock[it.product_id] ?? 0}` };
      }
      for (const it of p.p_items) stock[it.product_id] -= it.quantity;
      const r: SaleResult = { duplicate: false, transaction_id: `t${done.size}`, total_packets: 20, items: [] };
      done.set(p.p_idempotency_key, r);
      return r;
    }
  };
  return { deps, stock };
}
const networkDown = () => ({ message: 'TypeError: Failed to fetch' });

beforeEach(async () => { for (const p of await listPendingSales()) await removePendingSale(p.idempotencyKey); });

describe('offline sales and synchronization', () => {
  it('records a sale only after the server accepts it', async () => {
    const s = fakeServer({ p1: 50, p2: 10 });
    const o = await submitSale(payload(), 'x', s.deps);
    expect(o.kind).toBe('confirmed');
    expect(s.stock).toEqual({ p1: 32, p2: 8 });
    expect(await listPendingSales()).toHaveLength(0);
  });
  it('stores an offline sale as Pending synchronization and never reports it as confirmed', async () => {
    const s = fakeServer({ p1: 50, p2: 10 });
    const o = await submitSale(payload(), 'x', { ...s.deps, isOnline: () => false });
    expect(o.kind).toBe('queued');
    expect(s.stock).toEqual({ p1: 50, p2: 10 });
    expect((await listPendingSales())[0].status).toBe('pending');
  });
  it('queues (not confirms) when the request fails mid-flight, and a retry is safe', async () => {
    const s = fakeServer({ p1: 50, p2: 10 });
    const p = payload();
    expect((await submitSale(p, 'x', fakeServer({}, networkDown).deps)).kind).toBe('queued');
    const r = await retryPendingSales(s.deps);
    expect(r.synced).toBe(1);
    expect((await listPendingSales())[0].status).toBe('synced');
    expect(s.stock).toEqual({ p1: 32, p2: 8 });
  });
  it('does not double-deduct when a sale that already reached the server is synchronized again', async () => {
    const s = fakeServer({ p1: 50, p2: 10 });
    const p = payload();
    await s.deps.send(p);                                           // server committed; the client never heard back
    await submitSale(p, 'x', { ...s.deps, isOnline: () => false });
    const r = await retryPendingSales(s.deps);
    expect(r).toMatchObject({ synced: 0, alreadySynced: 1 });
    expect(s.stock).toEqual({ p1: 32, p2: 8 });
  });
  it('re-validates on the server: a stale offline sale is rejected and flagged, not silently applied', async () => {
    await submitSale(payload(), 'x', { ...fakeServer({}).deps, isOnline: () => false });
    const s = fakeServer({ p1: 5, p2: 10 });                          // another device sold the stock meanwhile
    const r = await retryPendingSales(s.deps);
    expect(r.rejected).toBe(1);
    const left = (await listPendingSales())[0];
    expect(left.status).toBe('rejected');
    expect(left.lastError).toMatch(/insufficient sellable stock/);
    expect(s.stock).toEqual({ p1: 5, p2: 10 });                        // nothing partially deducted
  });
  it('keeps unsynchronized sales across a browser refresh', async () => {
    await submitSale(payload(), 'x', { ...fakeServer({}).deps, isOnline: () => false });
    await closeDb();
    expect(await listPendingSales()).toHaveLength(1);
  });
  it('retries again later when the server is busy (deadlock) instead of losing the sale', async () => {
    await submitSale(payload(), 'x', { ...fakeServer({}).deps, isOnline: () => false });
    const busy = fakeServer({}, () => ({ code: '40P01', message: 'deadlock detected' }));
    expect(await retryPendingSales(busy.deps)).toMatchObject({ stillPending: 1, rejected: 0 });
    expect((await listPendingSales())[0].status).toBe('pending');
  });
});
