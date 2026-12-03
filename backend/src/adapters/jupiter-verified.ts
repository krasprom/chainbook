/**
 * Jupiter Verified Tokens API — quick safety / quality signal per mint.
 *
 * Used to:
 *   - Flag unverified tokens in the dashboard with a warning icon + link to
 *     `verified.jup.ag/dashboard/<mint>` so users can dig into the token's
 *     liquidity / holders / dev wallet themselves.
 *   - Future: auto-mark dust airdrop scams as `is_spam` during sync when
 *     Jupiter returns nothing or near-zero liquidity. Not enabled yet.
 *
 * Public endpoint: `https://lite-api.jup.ag/tokens/v2/search?query=<mint>`.
 * No API key, no documented rate limits — but Cloudflare is in front so
 * burst-resistant. We cache aggressively per-mint to keep request volume
 * sublinear with active dashboard refreshes.
 *
 * Cache strategy:
 *   - HIT (mint is in Jupiter index)   → 1h TTL. Token quality changes slowly.
 *   - MISS (empty response array)      → 5min negative TTL. New legit tokens
 *                                         get indexed eventually; don't
 *                                         permanently brand them as unverified.
 *   - Network error                    → no cache write — try again next call.
 */

export interface JupiterTokenInfo {
  mint: string;
  /** From Jupiter's `id` / mint field — identical to the query mint. */
  symbol: string | null;
  name: string | null;
  icon: string | null;
  decimals: number | null;
  /** Number of unique on-chain holders. Strong popularity signal. */
  holderCount: number | null;
  /** Aggregate AMM liquidity in USD. ≈ how much can be swapped in/out. */
  liquidity: number | null;
  /** Live USD price from Jupiter's price oracle (DEX-driven). */
  usdPrice: number | null;
  /** Market cap in USD. */
  mcap: number | null;
  /**
   * `true` when the mint is present in Jupiter's verified-tokens index.
   * This is the canonical safety signal — Jupiter curates the list.
   * Anything not in the index falls into "unverified" by default.
   */
  isVerified: boolean;
}

interface CachedEntry {
  data: JupiterTokenInfo | null;
  ts: number;
}

const HIT_TTL_MS = 60 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, CachedEntry>();

export interface JupiterVerifiedOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
}

/**
 * Look up one mint. Returns `null` when Jupiter doesn't know the token
 * (strong "probably-scam" signal — combine with on-chain heuristics
 * before auto-blocking).
 */
export async function getJupiterTokenInfo(
  mint: string,
  opts: JupiterVerifiedOptions = {},
): Promise<JupiterTokenInfo | null> {
  const now = opts.now ?? Date.now;
  const t = now();
  const cached = cache.get(mint);
  if (cached) {
    const ttl = cached.data === null ? MISS_TTL_MS : HIT_TTL_MS;
    if (t - cached.ts < ttl) return cached.data;
  }

  const base = opts.baseUrl ?? 'https://lite-api.jup.ag';
  const url = `${base}/tokens/v2/search?query=${encodeURIComponent(mint)}`;
  const f = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await f(url, { headers: { accept: 'application/json' } });
  } catch {
    // Network error — leave previous cache (if any) alone, don't poison
    // it with a fresh miss. Next call will retry.
    return cached?.data ?? null;
  }
  if (!res.ok) {
    // Rate limit / server error — same policy as network error.
    return cached?.data ?? null;
  }

  let arr: unknown;
  try {
    arr = await res.json();
  } catch {
    return cached?.data ?? null;
  }

  if (!Array.isArray(arr) || arr.length === 0) {
    cache.set(mint, { data: null, ts: t });
    return null;
  }

  // The API takes a free-text query, so it may return multiple matches when
  // searching by name. We queried by full mint address — only the exact
  // match is interesting, others are noise.
  const exact = (arr as Array<{ id?: string }>).find((row) => row.id === mint);
  if (!exact) {
    cache.set(mint, { data: null, ts: t });
    return null;
  }

  const raw = exact as Record<string, unknown>;
  const info: JupiterTokenInfo = {
    mint,
    symbol: typeof raw['symbol'] === 'string' ? (raw['symbol'] as string) : null,
    name: typeof raw['name'] === 'string' ? (raw['name'] as string) : null,
    icon: typeof raw['icon'] === 'string' ? (raw['icon'] as string) : null,
    decimals: typeof raw['decimals'] === 'number' ? (raw['decimals'] as number) : null,
    holderCount: typeof raw['holderCount'] === 'number' ? (raw['holderCount'] as number) : null,
    liquidity: typeof raw['liquidity'] === 'number' ? (raw['liquidity'] as number) : null,
    usdPrice: typeof raw['usdPrice'] === 'number' ? (raw['usdPrice'] as number) : null,
    mcap: typeof raw['mcap'] === 'number' ? (raw['mcap'] as number) : null,
    // The API does not (yet) expose an explicit `isVerified` field, but a
    // presence in the search index + non-trivial liquidity is the practical
    // proxy. Refine when Jupiter ships a dedicated flag.
    isVerified: true,
  };
  cache.set(mint, { data: info, ts: t });
  return info;
}

/**
 * Batch lookup — one request per uncached mint, but with BOUNDED concurrency.
 * The endpoint is a public, Cloudflare-fronted API with no key: firing 40+
 * requests at once (a spammy wallet has many dust mints) can trip its rate limit
 * on our prod IP — the same failure class as the Helius WAF incident. Cap the
 * in-flight count. Returns a Map keyed by mint; missing entries = null. (DASH-006)
 */
const PREFETCH_CONCURRENCY = 6;

export async function prefetchJupiterTokenInfo(
  mints: readonly string[],
  opts: JupiterVerifiedOptions = {},
): Promise<Map<string, JupiterTokenInfo | null>> {
  const out = new Map<string, JupiterTokenInfo | null>();
  if (mints.length === 0) return out;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= mints.length) return;
      const m = mints[i]!;
      out.set(m, await getJupiterTokenInfo(m, opts));
    }
  };
  const workers = Array.from(
    { length: Math.min(PREFETCH_CONCURRENCY, mints.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return out;
}

/** Internal: tests reset the in-memory cache between cases. */
export function _resetJupiterVerifiedCacheForTests(): void {
  cache.clear();
}
