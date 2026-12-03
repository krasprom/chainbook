// In-memory job registry for the per-wallet price backfill. The full sweep can
// take minutes (hundreds of DefiLlama buckets, especially when rate-limited), so
// the route fires it as a background job and returns immediately; the frontend
// polls the status. One job per (userId, walletId) — re-POSTing while a job runs
// returns the running job instead of starting a duplicate sweep.
import { backfillPricesForWallet, type BackfillPricesResult } from './price-backfill.js';

export interface BackfillJob {
  walletId: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  finishedAt?: number;
  result?: BackfillPricesResult;
  error?: string;
}

// Keyed by `${userId}:${walletId}`. Finished jobs are retained so a poll right
// after completion still sees the result; they're swept after RETAIN_MS.
const jobs = new Map<string, BackfillJob>();
const RETAIN_MS = 5 * 60 * 1000;

function key(userId: string, walletId: string): string {
  return `${userId}:${walletId}`;
}

export function getBackfillJob(userId: string, walletId: string): BackfillJob | null {
  return jobs.get(key(userId, walletId)) ?? null;
}

// Start a sweep if none is running for this wallet; returns the (new or existing)
// job. The work runs detached — callers respond 202 and let the client poll.
export function startBackfillJob(userId: string, walletId: string): BackfillJob {
  const k = key(userId, walletId);
  const existing = jobs.get(k);
  if (existing && existing.status === 'running') return existing;

  const job: BackfillJob = { walletId, status: 'running', startedAt: Date.now() };
  jobs.set(k, job);

  void backfillPricesForWallet(userId, walletId)
    .then((result) => {
      job.status = 'done';
      job.result = result;
      job.finishedAt = Date.now();
    })
    .catch((err: unknown) => {
      job.status = 'error';
      job.error = err instanceof Error ? err.message : 'backfill failed';
      job.finishedAt = Date.now();
      console.error(`[backfill] job for ${walletId} failed:`, err);
    })
    .finally(() => {
      // Evict the finished record after a grace window so the map can't grow
      // unbounded across many wallets/sessions.
      setTimeout(() => {
        const cur = jobs.get(k);
        if (cur && cur !== job) return; // a newer job replaced it — leave it
        if (cur && cur.status !== 'running') jobs.delete(k);
      }, RETAIN_MS).unref?.();
    });

  return job;
}
