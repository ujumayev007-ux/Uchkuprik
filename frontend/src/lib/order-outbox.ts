import { useSyncExternalStore } from 'react';
import { ApiError, post } from './api';

/**
 * Orders taken while the restaurant server could not be reached (Wi-Fi dropped, the
 * server computer restarting). They are kept on this device (localStorage survives a
 * restart of the application) and sent by themselves when the connection returns.
 *
 * Every entry carries the order's own idempotency key: the server returns the order it
 * already created for that key, so a request that timed out after the server saved it,
 * or a second device of the same cashier, can never create the order twice.
 */
export type OutboxStatus =
  // Waiting for the connection (Kutilmoqda / Qayta ulanmoqda).
  | 'PENDING'
  // Being sent now (Yuborilmoqda).
  | 'SENDING'
  // The server confirmed it (Yuborildi).
  | 'SENT'
  // The server refused it for a real reason (Yuborilmadi): shown with that reason.
  | 'FAILED'
  // The cashier removed it before it was sent (Bekor qilindi).
  | 'CANCELLED';

export type OutboxEntry = {
  key: string;
  body: Record<string, unknown>;
  summary: string;
  total: number;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  nextTryAt: number;
  status: OutboxStatus;
  lastError: string | null;
  orderId: string | null;
  number: number | null;
};

const STORAGE_KEY = `ff-order-outbox:${typeof location === 'undefined' ? '' : location.host}`;
const KEEP_DONE_MS = 12 * 3_600_000;
const listeners = new Set<() => void>();
let snapshot: OutboxEntry[] = load();

function load(): OutboxEntry[] {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(value) ? (value as OutboxEntry[]) : [];
  } catch {
    return [];
  }
}

function save(entries: OutboxEntry[]) {
  const now = Date.now();
  snapshot = entries.filter(
    (entry) =>
      entry.status === 'PENDING' ||
      entry.status === 'SENDING' ||
      entry.status === 'FAILED' ||
      now - Date.parse(entry.updatedAt) < KEEP_DONE_MS,
  );
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    /* Storage full or blocked: the list still lives in memory until a reload. */
  }
  for (const listener of listeners) listener();
}

function update(key: string, change: Partial<OutboxEntry>) {
  save(
    snapshot.map((entry) =>
      entry.key === key
        ? { ...entry, ...change, updatedAt: new Date().toISOString() }
        : entry,
    ),
  );
}

// Another window of the same device (or a reload) changed the list.
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    snapshot = load();
    for (const listener of listeners) listener();
  });

export function useOutbox(): OutboxEntry[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
  );
}

export const outboxPending = (entries: OutboxEntry[]) =>
  entries.filter(
    (entry) => entry.status === 'PENDING' || entry.status === 'SENDING',
  );

/** No answer at all (network, timeout, a server that is starting): try again later. */
// (Gateway pages of a starting server arrive as status 0 too; a JSON 503 from our own
// rules is a real answer and is not retried.)
export const isConnectionError = (error: unknown) =>
  error instanceof ApiError && error.status === 0;

export function saveOfflineOrder(input: {
  key: string;
  body: Record<string, unknown>;
  summary: string;
  total: number;
}) {
  if (snapshot.some((entry) => entry.key === input.key)) return;
  const now = new Date().toISOString();
  save([
    ...snapshot,
    {
      ...input,
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      nextTryAt: Date.now() + 3000,
      status: 'PENDING',
      lastError: null,
      orderId: null,
      number: null,
    },
  ]);
  scheduleFlush(3000);
}

export function cancelOfflineOrder(key: string) {
  const entry = snapshot.find((item) => item.key === key);
  if (!entry || (entry.status !== 'PENDING' && entry.status !== 'FAILED'))
    return;
  update(key, { status: 'CANCELLED', lastError: null });
}

export function retryOfflineOrder(key: string) {
  update(key, { status: 'PENDING', nextTryAt: 0, lastError: null });
  scheduleFlush(0);
}

export function clearFinished() {
  save(
    snapshot.filter(
      (entry) => entry.status !== 'SENT' && entry.status !== 'CANCELLED',
    ),
  );
}

type SentHandler = (entry: OutboxEntry) => void;
const sentHandlers = new Set<SentHandler>();
/** Called once for each order the server confirmed (e.g. to print the kitchen ticket). */
export function onOfflineOrderSent(handler: SentHandler) {
  sentHandlers.add(handler);
  return () => {
    sentHandlers.delete(handler);
  };
}

// 3 s, 6 s, 12 s ... at most one minute between attempts.
const backoff = (attempt: number) => Math.min(60_000, 3000 * 2 ** attempt);
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;

export function scheduleFlush(delay = 0) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void flushOutbox();
  }, delay);
}

/** Sends every waiting order, oldest first; stops at the first connection failure. */
export async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const now = Date.now();
      const next = snapshot
        .filter((entry) => entry.status === 'PENDING' && entry.nextTryAt <= now)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) break;
      update(next.key, { status: 'SENDING', attempts: next.attempts + 1 });
      try {
        const order = await post<{ id: string; number: number }>(
          '/orders',
          next.body,
        );
        update(next.key, {
          status: 'SENT',
          orderId: order.id,
          number: order.number,
          lastError: null,
        });
        const sent = snapshot.find((entry) => entry.key === next.key);
        if (sent) for (const handler of sentHandlers) handler(sent);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error ?? '');
        if (
          isConnectionError(error) ||
          (error instanceof ApiError && error.status === 401)
        ) {
          // Still offline (or signed out): wait and try again; later orders wait too,
          // so the kitchen receives them in the order they were taken.
          update(next.key, {
            status: 'PENDING',
            lastError: message,
            nextTryAt: Date.now() + backoff(next.attempts),
          });
          break;
        }
        update(next.key, { status: 'FAILED', lastError: message });
      }
    }
  } finally {
    flushing = false;
    const waiting = snapshot.filter((entry) => entry.status === 'PENDING');
    if (waiting.length > 0)
      scheduleFlush(
        Math.max(
          1000,
          Math.min(...waiting.map((entry) => entry.nextTryAt)) - Date.now(),
        ),
      );
  }
}

// Orders left in SENDING when the page was closed are sent again (the key is the same,
// so the server answers with the existing order if the first attempt arrived).
if (snapshot.some((entry) => entry.status === 'SENDING'))
  save(
    snapshot.map((entry) =>
      entry.status === 'SENDING' ? { ...entry, status: 'PENDING' } : entry,
    ),
  );
if (snapshot.some((entry) => entry.status === 'PENDING')) scheduleFlush(2000);
