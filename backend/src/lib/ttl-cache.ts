/**
 * TTL cache with in-flight de-duplication ("single-flight").
 *
 * The DeFi adapters and on-chain fetchers cache results per wallet for ~60s.
 * A plain result cache still lets a cache MISS stampede: when /holdings and
 * /defi both ask for the same wallet during the cold window, both run the full
 * (expensive, paid-RPC) fetch. Storing the in-flight PROMISE — not just the
 * resolved value — collapses concurrent misses into one fetch.
 */
export interface TtlCache<T> {
  /** Get the cached value if fresh, else run loader (de-duping concurrent
   *  callers for the same key) and cache the result. */
  get(key: string, loader: () => Promise<T>): Promise<T>;
  /** Drop one key (e.g. on a forced refresh). */
  delete(key: string): void;
  /** Drop everything (used by the test-reset helpers). */
  clear(): void;
}

export function createTtlCache<T>(ttlMs: number, now: () => number = Date.now): TtlCache<T> {
  const resolved = new Map<string, { value: T; ts: number }>();
  const inflight = new Map<string, Promise<T>>();

  return {
    async get(key, loader) {
      const t = now();
      const hit = resolved.get(key);
      if (hit && t - hit.ts < ttlMs) return hit.value;

      // A fetch for this key is already running — await it instead of starting
      // a second one.
      const pending = inflight.get(key);
      if (pending) return pending;

      const p = (async () => {
        try {
          const value = await loader();
          resolved.set(key, { value, ts: now() });
          return value;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
      return p;
    },
    delete(key) {
      resolved.delete(key);
      inflight.delete(key);
    },
    clear() {
      resolved.clear();
      inflight.clear();
    },
  };
}
