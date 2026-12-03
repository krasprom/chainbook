/**
 * In-memory sync queue. Concurrency-limited via p-queue. Designed so the queue
 * implementation can later be swapped for BullMQ (Redis) without changing call
 * sites — the public API is `enqueueSync(userId, walletId)`.
 *
 * Each enqueue marks the wallet as 'syncing' immediately (before the task is
 * scheduled) so the UI can poll /api/sync/status. Failures are recorded in
 * sync_status with error_message.
 */
import PQueue from 'p-queue';
import { eq, and } from 'drizzle-orm';
import { syncWallet } from './sync.js';
import { getDb } from '../db/db.js';
import { syncStatus } from '../db/schema.js';

// Global cap across all users. Per-user fairness is layered on top so one
// user's many wallets (or a Force-collect-all burst) can't occupy every slot
// and starve other users — each user runs at most one sync at a time, while
// the queue still processes a second user concurrently.
const queue = new PQueue({ concurrency: 2 });
const PER_USER_CONCURRENCY = 1;
const userInFlight = new Map<string, number>();

interface PendingItem {
  userId: string;
  walletId: string;
  /** Override the routine SYNC_MAX_PAGES cap. Used by the Force-collect-all
   *  endpoint to backfill deeper history (e.g. 5000 pages = 500k tx). */
  maxPagesOverride?: number;
}

const pending = new Set<string>();
const key = (i: PendingItem) => `${i.userId}:${i.walletId}`;

export interface EnqueueResult {
  queued: boolean;
  /** Resolves once the wallet's `syncing` status is written; routes await it before responding, so the UI's very
   *  next status poll already sees the sync. Resolved for an item that was already pending. */
  marked: Promise<void>;
}

export function enqueueSync(item: PendingItem, marked?: Promise<void>): EnqueueResult {
  const k = key(item);
  if (pending.has(k)) return { queued: false, marked: Promise.resolve() };
  pending.add(k);
  // Written here, not inside the queued task: the task may wait on the global slot or the per-user gate (50 ms
  // re-enqueue loop), and a row that stays `synced` meanwhile reads as "nothing happened" to the status poll.
  const markedNow = marked ?? markSyncing(item.userId, item.walletId).catch((err) => {
    console.error(`[sync-queue] could not mark wallet ${item.walletId} syncing:`, err);
  });

  void queue.add(async () => {
    // Per-user gate: if this user already has a sync running, yield the global
    // slot back to the queue (re-enqueue) so another user can proceed. The
    // wallet stays in `pending` so it isn't lost or duplicated.
    if ((userInFlight.get(item.userId) ?? 0) >= PER_USER_CONCURRENCY) {
      await new Promise((r) => setTimeout(r, 50));
      pending.delete(k);
      enqueueSync(item, markedNow);
      return;
    }
    userInFlight.set(item.userId, (userInFlight.get(item.userId) ?? 0) + 1);
    try {
      await markedNow;
      await syncWallet(item.userId, item.walletId, {
        ...(item.maxPagesOverride !== undefined ? { maxPagesOverride: item.maxPagesOverride } : {}),
      });
    } catch (err) {
      console.error(`[sync-queue] error for wallet ${item.walletId}:`, err);
      const db = getDb();
      await db
        .update(syncStatus)
        .set({
          status: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(syncStatus.walletId, item.walletId),
            eq(syncStatus.userId, item.userId),
          ),
        );
    } finally {
      const n = (userInFlight.get(item.userId) ?? 1) - 1;
      if (n <= 0) userInFlight.delete(item.userId);
      else userInFlight.set(item.userId, n);
      pending.delete(k);
    }
  });

  return { queued: true, marked: markedNow };
}

async function markSyncing(userId: string, walletId: string): Promise<void> {
  const db = getDb();
  await db
    .insert(syncStatus)
    .values({ userId, walletId, status: 'syncing' })
    .onConflictDoUpdate({
      target: [syncStatus.userId, syncStatus.walletId],
      set: { status: 'syncing', updatedAt: new Date(), errorMessage: null },
    });
}

export function queueDepth(): number {
  return queue.size + queue.pending;
}

/** Wait until all queued jobs finish. Used by tests. */
export async function drainQueue(): Promise<void> {
  await queue.onIdle();
}
