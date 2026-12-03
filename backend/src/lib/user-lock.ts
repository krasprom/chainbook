/**
 * In-process per-user mutex (single-flight serialization).
 *
 * Serialises async work per user so N concurrent requests from the same user
 * run one-at-a-time instead of piling up — important for expensive,
 * cache-warming computes (gains FIFO, AI narrator) where a burst of identical
 * uncached requests would otherwise each do the full work and starve the
 * single-process event loop.
 *
 * Single-process only; horizontal scaling would need Redis or a Postgres
 * advisory lock keyed on user_id.
 */
const locks = new Map<string, Promise<unknown>>();

export function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.finally(() => {
    // Only clear if no newer request chained on top of us.
    if (locks.get(userId) === tracked) locks.delete(userId);
  });
  // The caller awaits `next`. `tracked` only detects settlement for cleanup —
  // attach a no-op catch so a rejection on `next` doesn't surface as an
  // unhandled rejection on the tracked copy nobody awaits.
  tracked.catch(() => {});
  locks.set(userId, tracked);
  return next;
}

/** Yield the event loop so other pending requests' microtasks can interleave
 *  before a long synchronous block (e.g. the FIFO pass). */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
