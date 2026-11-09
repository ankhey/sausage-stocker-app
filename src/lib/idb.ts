import { IDBPDatabase, openDB } from 'idb';
import type { ReceiptDraft, ReceiptPayload } from '../domain/receipt';
import type { Catalog } from '../domain/catalog';
import type { SalePayload } from '../domain/sales';

/**
 * Local-only storage. Everything here is UNCONFIRMED data that lives on this device:
 *  - drafts:   a half-filled receiving form
 *  - pending:  completed receipts waiting to be sent (outbox)
 *  - catalog:  a copy of products/supplier links so lookups work offline
 * Nothing in these stores is ever treated as saved to the cloud.
 */
export interface PendingReceipt {
  idempotencyKey: string;
  payload: ReceiptPayload;
  summary: string;
  createdAt: string;
  status: 'pending' | 'rejected';
  lastError?: string;
}

let dbp: Promise<IDBPDatabase> | null = null;
function db(): Promise<IDBPDatabase> {
  if (!dbp) {
    dbp = openDB('stocker', 2, {
      upgrade(d, oldVersion) {
        if (oldVersion < 1) {
          d.createObjectStore('drafts');
          d.createObjectStore('pending', { keyPath: 'idempotencyKey' });
          d.createObjectStore('catalog');
        }
        if (oldVersion < 2) d.createObjectStore('pending_sales', { keyPath: 'idempotencyKey' });
      }
    });
  }
  return dbp;
}
/** Closes the connection (used by tests to simulate a browser refresh). */
export async function closeDb(): Promise<void> {
  if (dbp) { (await dbp).close(); dbp = null; }
}

const notify = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event('outbox-changed')); };

export const saveDraft = (shopId: string, d: ReceiptDraft) => saveDraftKey(`${shopId}:receive`, d);
export const loadDraft = (shopId: string) => loadDraftKey<ReceiptDraft>(`${shopId}:receive`);
export const clearDraft = (shopId: string) => clearDraftKey(`${shopId}:receive`);

export async function enqueue(p: PendingReceipt) { await (await db()).put('pending', p); notify(); }
export async function listPending(): Promise<PendingReceipt[]> {
  const all = (await (await db()).getAll('pending')) as PendingReceipt[];
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export async function removePending(key: string) { await (await db()).delete('pending', key); notify(); }
export async function markRejected(key: string, message: string) {
  const d = await db();
  const cur = (await d.get('pending', key)) as PendingReceipt | undefined;
  if (cur) { await d.put('pending', { ...cur, status: 'rejected', lastError: message }); notify(); }
}

export const saveCatalogCache = (shopId: string, c: Omit<Catalog, 'fromCache'>) => putCache(shopId, c);
export const loadCatalogCache = (shopId: string) => getCache<Omit<Catalog, 'fromCache'>>(shopId);

// ---- generic keyed drafts and caches (Level 2) -----------------------------------------------------
export async function saveDraftKey(key: string, value: unknown) { await (await db()).put('drafts', value, key); }
export async function loadDraftKey<T>(key: string): Promise<T | null> { return ((await (await db()).get('drafts', key)) as T | undefined) ?? null; }
export async function clearDraftKey(key: string) { await (await db()).delete('drafts', key); }
export async function putCache(key: string, value: unknown) { await (await db()).put('catalog', value, key); }
export async function getCache<T>(key: string): Promise<T | null> { return ((await (await db()).get('catalog', key)) as T | undefined) ?? null; }

// ---- offline sales outbox ---------------------------------------------------------------------------
// A sale here is stored ONLY on this device: "pending" until the server accepts it, then "synced".
// A "rejected" sale was refused by the server (for example the stock was sold elsewhere first) and is NOT in stock records.
export interface PendingSale {
  idempotencyKey: string;
  payload: SalePayload;
  summary: string;
  createdAt: string;
  status: 'pending' | 'rejected' | 'synced';
  lastError?: string;
  syncedAt?: string;
  transactionId?: string;
}
export async function enqueueSale(p: PendingSale) { await (await db()).put('pending_sales', p); notify(); }
export async function listPendingSales(): Promise<PendingSale[]> {
  const all = (await (await db()).getAll('pending_sales')) as PendingSale[];
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export async function removePendingSale(key: string) { await (await db()).delete('pending_sales', key); notify(); }
export async function markSaleRejected(key: string, message: string) {
  const d = await db();
  const cur = (await d.get('pending_sales', key)) as PendingSale | undefined;
  if (cur) { await d.put('pending_sales', { ...cur, status: 'rejected', lastError: message }); notify(); }
}
export async function markSaleSynced(key: string, transactionId: string) {
  const d = await db();
  const cur = (await d.get('pending_sales', key)) as PendingSale | undefined;
  if (cur) { await d.put('pending_sales', { ...cur, status: 'synced', transactionId, syncedAt: new Date().toISOString(), lastError: undefined }); }
  // keep only the 20 most recent synchronised records as a visible receipt trail
  const synced = ((await d.getAll('pending_sales')) as PendingSale[]).filter((s) => s.status === 'synced')
    .sort((a, b) => (b.syncedAt ?? '').localeCompare(a.syncedAt ?? ''));
  for (const old of synced.slice(20)) await d.delete('pending_sales', old.idempotencyKey);
  notify();
}
export async function markSalePending(key: string) {
  const d = await db();
  const cur = (await d.get('pending_sales', key)) as PendingSale | undefined;
  if (cur) { await d.put('pending_sales', { ...cur, status: 'pending', lastError: undefined }); notify(); }
}
