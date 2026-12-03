import { and, eq, inArray, or, type SQL } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { priceHistory } from '../db/schema.js';
import { SOL_MINT_NORMALIZED, WSOL_MINT } from './helius-types.js';
import { BoundedMap } from '../lib/bounded-map.js';
import { withFetchTimeout } from '../lib/fetch-timeout.js';

// Hard per-request timeout for DefiLlama — a hung socket must not stall a sync.
const PRICE_FETCH_TIMEOUT_MS = 30_000;

// Default consecutive-429 streak after which the sync price path stops hammering
// DefiLlama. sync.ts doesn't pass abortOn429Streak, so without this a solid 429
// wall makes one window's prefetch retry every chunk (90s+) → sync looks hung.
const SYNC_429_STREAK = 8;

// Backfill path only (abortOn429Streak set): on a 429, wait then retry the chunk
// a bounded number of times before giving up. The wait is CAPPED — DefiLlama's
// free tier sends absurd Retry-After values (observed 2959s ≈ 49 min); honoring
// them would block the backfill for the better part of an hour. A short capped
// wait lets tokens DefiLlama actually has (JSOL, real LSTs) survive a transient
// throttle, while a hard-down DefiLlama still bails fast via the streak abort.
const BACKFILL_MAX_BACKOFF_MS = 15_000;
const BACKFILL_MAX_RETRIES = 3;

/**
 * Historical price lookup via DefiLlama Coins API.
 * - Free, no API key required.
 * - Solana mints are queried as `solana:<mint>`.
 * - Native SOL marker (43-char `So11…111`) is mapped to canonical wSOL mint for pricing.
 * - Granularity: DefiLlama returns the closest known datapoint within `searchWidth`
 *   (default 12h — wide enough to bridge typical indexing lag on low-liquidity
 *   LSTs without losing meaningful temporal accuracy for an accounting ledger).
 *   Confidence < 0.5 is treated as "no price".
 * - Fresh-tx fallback: for buckets within ~6h of "now" that came back with no
 *   historical datapoint, we make one extra hit to `/prices/current/...` and
 *   use the current price. DefiLlama can lag minutes-to-hours indexing fresh
 *   transactions (especially JSOL-class LSTs); without this, those rows land
 *   in the DB with `price_usd = NULL` and stay that way forever because the
 *   sync INSERT is ON CONFLICT DO NOTHING.
 *
 * Persistent cache: lookups go through `price_history` table first (shared
 * across users). At SaaS scale top-50 mints cover ~99% of queries, so the
 * first sync that touches SOL@bucket warms the cache for every subsequent
 * sync. Best-effort — DB outages fall through to the network path so we
 * never block on cache.
 *
 * https://defillama.com/docs/api → coins.llama.fi
 */

/** DefiLlama keys SOL by canonical wSOL mint, not by Helius's 43-char native marker. */
const priceMint = (mint: string) => (mint === SOL_MINT_NORMALIZED ? WSOL_MINT : mint);

/**
 * USD-pegged stablecoins on Solana whose price we treat as exactly $1.00 — we
 * never query DefiLlama for them. Pegs occasionally drift by a few basis
 * points on oracles, which makes ledger value-fields wobble (e.g., USDC
 * transfer of 5005 → "$5,004") and produces gaps when DefiLlama just lacks
 * a datapoint (NULL → "—" in the UI). For accounting purposes 1:1 is the
 * truth users expect.
 *
 * Keep this list conservative — only mints that are unambiguously USD-pegged
 * by issuer policy. Yield-bearing wrappers (sUSDC, jlpUSDC, etc.) are NOT
 * on this list because their value floats.
 */
export const USD_STABLE_MINTS = new Set<string>([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC (Circle)
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT (Tether)
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD (PayPal)
  'EjmyN6qEC1Tf1JxiG1ae7UTJhUxSwk1TCWNWqxWV4J6o', // DAI (Wormhole)
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA',  // USDS (Sky / ex-DAI)
  'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX',  // USDH (Hubble)
  'AJ1W9A9N9dEMdVyoDiam2rV44gnBm2csrPDP7xqcapgX', // USDG (Paxos / Global Dollar)
]);

export interface PriceTable {
  get(mint: string, timestamp: number): number | null;
  /** True when fetching was cut short by a 429 streak (see abortOn429Streak).
   * Cache-hit prices are still present; some remote-fetch buckets are not. */
  rateLimited?: boolean;
}

/**
 * Pluggable shared cache. Default impl backs onto the `price_history` table
 * via getDb(); pass `priceStore: null` from unit tests that don't have a DB.
 * Both methods are best-effort — a thrown error is swallowed and the caller
 * falls back to the network path.
 */
export interface PriceStore {
  lookup(pairs: ReadonlyArray<{ mint: string; bucketTs: number }>): Promise<Map<string, number>>;
  persist(
    entries: ReadonlyArray<{ mint: string; bucketTs: number; price: number; source: string }>,
  ): Promise<void>;
}

export interface PrefetchPricesOptions {
  /** Default 300s — bucket transactions to this many seconds to reduce request count. */
  bucketSeconds?: number;
  /** DefiLlama searchWidth (e.g. "4h", "30m"). Default "12h" — see prices.ts header. */
  searchWidth?: string;
  /**
   * For buckets whose timestamp is within `recentWindowSeconds` of "now" and
   * still came back without a price, do one fallback hit to
   * `/prices/current/...` and use that. Closes the DefiLlama indexing-lag
   * gap on fresh transactions (especially low-liquidity LSTs like JSOL).
   * 0 disables the fallback. Default 6h.
   */
  recentWindowSeconds?: number;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Test seam — defaults to Date.now. */
  now?: () => number;
  /**
   * Override the persistent cache. `undefined` → default DB-backed store.
   * `null` → caching disabled (unit tests, ad-hoc one-shot lookups).
   */
  priceStore?: PriceStore | null;
  /**
   * Stop hitting DefiLlama after this many consecutive 429 (rate-limit)
   * responses — once it's throttling us, every further chunk just wastes a
   * round-trip and drags a big backfill into the minutes. The cache hits found
   * in pass 1 are still returned; only the remote fetch is cut short. 0/unset
   * disables the early-out (default behavior). Reported back via the returned
   * table's `.rateLimited` flag.
   */
  abortOn429Streak?: number;
  /** @deprecated No-op. The sync path no longer retries 429 (DefiLlama sends a
   *  huge Retry-After; retrying within one sync stalled it). Kept for callers. */
  maxRetries?: number;
  /**
   * Sleep used between 429 retries on the BACKFILL path (abortOn429Streak set).
   * Sync path never retries, so this is unused there. Defaults to real
   * setTimeout; tests inject a recording no-op for determinism.
   */
  sleepImpl?: (ms: number) => Promise<void>;
  /**
   * When false, skip every DefiLlama network call entirely (cache/stable pins
   * still apply; missing prices come back null). The default reads
   * `PRICES_NETWORK_ENABLED !== 'false'` so the test setup can pin sync-path
   * tests to a deterministic, network-free price layer — DefiLlama is the one
   * live dependency the rest of the suite already stubs out (Kamino/Meteora/
   * Jupiter via their *_ENABLED flags).
   */
  networkEnabled?: boolean;
}

interface DllamaResponse {
  coins: Record<string, { price: number; timestamp: number; confidence?: number }>;
}

/**
 * Default cache store backed by the `price_history` table. Both methods
 * silently no-op on any DB error (table missing, pool not initialised,
 * network glitch) so the caller can still serve live prices.
 */
function defaultPriceStore(): PriceStore {
  return {
    async lookup(pairs) {
      const out = new Map<string, number>();
      if (pairs.length === 0) return out;
      try {
        const db = getDb();
        // Group by bucket → one `bucket = X AND mint IN (...)` per bucket.
        // Keeps the WHERE clause O(bucketCount), not O(pairCount), and
        // exploits the (mint, bucket_ts) PK as a clean range scan.
        const byBucket = new Map<number, string[]>();
        for (const p of pairs) {
          const arr = byBucket.get(p.bucketTs) ?? [];
          arr.push(p.mint);
          byBucket.set(p.bucketTs, arr);
        }
        const clauses: SQL[] = [];
        for (const [bts, mints] of byBucket) {
          const clause = and(
            eq(priceHistory.bucketTs, bts),
            inArray(priceHistory.mint, mints),
          );
          if (clause) clauses.push(clause);
        }
        if (clauses.length === 0) return out;
        const where = clauses.length === 1 ? clauses[0]! : or(...clauses);
        const rows = await db
          .select({
            mint: priceHistory.mint,
            bucketTs: priceHistory.bucketTs,
            price: priceHistory.price,
          })
          .from(priceHistory)
          .where(where);
        for (const r of rows) out.set(`${r.bucketTs}|${r.mint}`, Number(r.price));
      } catch {
        // best-effort
      }
      return out;
    },
    async persist(entries) {
      if (entries.length === 0) return;
      try {
        const db = getDb();
        await db
          .insert(priceHistory)
          .values(
            entries.map((e) => ({
              mint: e.mint,
              bucketTs: e.bucketTs,
              price: String(e.price),
              source: e.source,
            })),
          )
          .onConflictDoNothing({ target: [priceHistory.mint, priceHistory.bucketTs] });
      } catch {
        // best-effort
      }
    },
  };
}

/**
 * Fetch historical USD prices for every (mint, timestamp) pair in the input.
 * Returned table maps the *original* (mint, timestamp) to the bucket price.
 */
export async function prefetchPrices(
  pairs: Iterable<{ mint: string; timestamp: number }>,
  opts: PrefetchPricesOptions = {},
): Promise<PriceTable> {
  const bucket = opts.bucketSeconds ?? 300;
  const searchWidth = opts.searchWidth ?? '12h';
  const recentWindowS = opts.recentWindowSeconds ?? 6 * 3600;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, PRICE_FETCH_TIMEOUT_MS);
  const base = opts.baseUrl ?? 'https://coins.llama.fi';
  const nowS = Math.floor((opts.now ?? Date.now)() / 1000);
  const store: PriceStore | null =
    opts.priceStore === undefined ? defaultPriceStore() : opts.priceStore;
  const networkEnabled = opts.networkEnabled ?? process.env['PRICES_NETWORK_ENABLED'] !== 'false';

  // Group: bucket_ts → set of mints (mapped to DefiLlama-friendly form).
  // Skip USD-pegged stablecoins entirely — they get priced at exactly $1
  // in the returned table, no network call needed.
  const byBucket = new Map<number, Set<string>>();
  for (const { mint, timestamp } of pairs) {
    if (USD_STABLE_MINTS.has(mint)) continue;
    const b = timestamp - (timestamp % bucket);
    const set = byBucket.get(b) ?? new Set<string>();
    set.add(priceMint(mint));
    byBucket.set(b, set);
  }

  // bucket_ts|mint → price
  const cache = new Map<string, number>();

  // Pass 1 — shared persistent cache. Pulled in one batched query.
  if (store) {
    const lookupPairs: Array<{ mint: string; bucketTs: number }> = [];
    for (const [bucketTs, mints] of byBucket) {
      for (const m of mints) lookupPairs.push({ mint: m, bucketTs });
    }
    const hits = await store.lookup(lookupPairs);
    for (const [k, v] of hits) cache.set(k, v);
  }

  // Track what's freshly fetched this call so we can persist exactly the new
  // rows at the end (not the cache hits, which are already in the table).
  const fresh: Array<{ mint: string; bucketTs: number; price: number; source: string }> = [];

  // When DefiLlama starts 429-ing, every further chunk is a wasted round-trip;
  // after `abortOn429Streak` consecutive 429s we stop fetching (a big backfill
  // would otherwise crawl for minutes). A non-429 response resets the streak.
  const streakLimit = opts.abortOn429Streak ?? 0;
  let streak429 = 0;
  let rateLimited = false;
  // Backfill (streakLimit > 0) rides out a transient 429 with a bounded, capped
  // backoff; the sync path (streakLimit === 0) never retries. Default sleep is
  // real setTimeout; tests inject a recording no-op.
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backfillRetries = streakLimit > 0 ? BACKFILL_MAX_RETRIES : 0;

  // Pass 2 — DefiLlama historical for the cache misses. Each unit fetches one
  // (bucket × 50-mint chunk) and writes hits into the shared cache/fresh. The
  // writes are safe to interleave (JS single-threaded; no await between the
  // read-modify-writes below).
  const CHUNK = 50;
  type Unit = { bucketTs: number; slice: string[] };
  const units: Unit[] = [];
  for (const [bucketTs, mints] of byBucket) {
    const missing = [...mints].filter((m) => !cache.has(`${bucketTs}|${m}`));
    for (let i = 0; i < missing.length; i += CHUNK) {
      units.push({ bucketTs, slice: missing.slice(i, i + CHUNK) });
    }
  }

  // Returns 'ok' | '429' | 'skip' so the serial caller can run the streak
  // counter; the parallel caller ignores it (streak abort is sequential-only).
  async function fetchUnit(u: Unit): Promise<'ok' | '429' | 'skip'> {
    if (!networkEnabled) return 'skip'; // network-free mode (tests): no remote price calls
    const coins = u.slice.map((m) => `solana:${encodeURIComponent(m)}`).join(',');
    const url = `${base}/prices/historical/${u.bucketTs}/${coins}?searchWidth=${searchWidth}`;
    // Retry ONLY 429 (rate-limit) with backoff — DefiLlama's free tier throttles
    // a busy sync routinely, and a dropped chunk meant a permanent NULL price.
    // 5xx and network glitches are NOT retried: they're rarer, a retry rarely
    // helps within one sync, and retrying them would multiply latency on the
    // hot sync path. Re-issues the request each attempt — never re-reads a
    // consumed body. After the budget is spent we report '429'/'skip' so the
    // caller's streak/abort logic still runs.
    // Do NOT retry 429 on the sync path. DefiLlama's free tier rate-limits our
    // IP with a huge Retry-After (observed 2959s ≈ 49 min), so retrying within
    // one sync is pointless and — multiplied across chunks and concurrency —
    // stalls the whole sync for minutes, so it never reaches the final
    // SWAP-classification pass. Report '429' immediately; the caller's streak
    // abort then bails fast, and the price backfill / next sync fills the gap
    // once the limit clears.
    // In backfill mode, retry a 429 up to `backfillRetries` times with a capped
    // wait; the sync path (backfillRetries === 0) falls straight through to the
    // single `return '429'` below.
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await f(url, { headers: { accept: 'application/json' } });
      } catch {
        return 'skip'; // network glitch — prices simply absent
      }
      if (res.status === 429) {
        if (attempt < backfillRetries) {
          // Honor Retry-After but CAP it — never block on DefiLlama's 2959s.
          const ra = Number(res.headers.get('retry-after'));
          const waitMs = Math.min(
            BACKFILL_MAX_BACKOFF_MS,
            Number.isFinite(ra) && ra > 0 ? ra * 1000 : (attempt + 1) * 2000,
          );
          await sleep(waitMs);
          continue;
        }
        console.warn(`[prices] DefiLlama 429 (rate-limited) on historical chunk of ${u.slice.length} mints`);
        return '429';
      }
      if (!res.ok) {
        console.warn(`[prices] DefiLlama HTTP ${res.status} on historical chunk of ${u.slice.length} mints`);
        return 'skip';
      }
      let json: DllamaResponse;
      try {
        json = (await res.json()) as DllamaResponse;
      } catch {
        console.warn(`[prices] DefiLlama returned non-JSON for historical chunk of ${u.slice.length} mints (often HTML rate-limit page)`);
        return 'skip';
      }
      for (const [key, val] of Object.entries(json.coins ?? {})) {
        if ((val.confidence ?? 1) < 0.5) continue;
        const mint = key.replace(/^solana:/, '');
        cache.set(`${u.bucketTs}|${mint}`, val.price);
        fresh.push({ mint, bucketTs: u.bucketTs, price: val.price, source: 'defillama-historical' });
      }
      return 'ok';
    }
  }

  if (streakLimit > 0) {
    // Backfill caller: keep the sequential streak-abort semantics verbatim.
    for (const u of units) {
      const r = await fetchUnit(u);
      if (r === '429') {
        streak429 += 1;
        if (streak429 >= streakLimit) {
          console.warn(`[prices] aborting historical fetch after ${streak429} consecutive 429s`);
          rateLimited = true;
          break;
        }
      } else if (r === 'ok') {
        streak429 = 0;
      }
    }
  } else {
    // Sync caller: fetch units with bounded concurrency to cut wall-time across
    // many buckets. Kept modest (3) so a busy sync doesn't burst past
    // DefiLlama's free-tier limit faster than the per-chunk backoff can recover.
    //
    // Streak abort applies HERE too (default SYNC_429_STREAK, since sync.ts
    // doesn't pass abortOn429Streak): when DefiLlama solidly 429s, each chunk
    // otherwise retries with backoff and one window's prefetch balloons to 90s+,
    // which reads as a hung sync. Once the running 429 streak hits the limit we
    // stop scheduling new chunks; the missing prices are filled by a later sync
    // / the price backfill pass. A non-429 result resets the streak.
    const CONCURRENCY = 3;
    const parallelStreakLimit = streakLimit || SYNC_429_STREAK;
    let next = 0;
    const runners = Array.from({ length: Math.min(CONCURRENCY, units.length) }, async () => {
      while (next < units.length && !rateLimited) {
        const idx = next;
        next += 1;
        const r = await fetchUnit(units[idx]!);
        if (r === '429') {
          streak429 += 1;
          if (streak429 >= parallelStreakLimit) {
            console.warn(`[prices] aborting sync-path historical fetch after ${streak429} consecutive 429s`);
            rateLimited = true;
          }
        } else if (r === 'ok') {
          streak429 = 0;
        }
      }
    });
    await Promise.all(runners);
  }

  // Pass 3 — recent-window fallback to /prices/current/. Anything still
  // missing in a bucket close to "now" (or in the future for end-of-day
  // snapshots taken earlier in the day) gets priced from current. Doesn't
  // touch old buckets — snapshot of 2024-12-01 must not borrow today's price.
  if (recentWindowS > 0 && !rateLimited && networkEnabled) {
    const recentMissingMints = new Set<string>();
    for (const [bucketTs, mints] of byBucket) {
      if (bucketTs < nowS - recentWindowS) continue;
      for (const m of mints) {
        if (!cache.has(`${bucketTs}|${m}`)) recentMissingMints.add(m);
      }
    }
    if (recentMissingMints.size > 0) {
      const currentByMint = new Map<string, number>();
      const arr = [...recentMissingMints];
      const CHUNK = 50;
      for (let i = 0; i < arr.length; i += CHUNK) {
        const slice = arr.slice(i, i + CHUNK);
        const coins = slice.map((m) => `solana:${m}`).join(',');
        const url = `${base}/prices/current/${coins}`;
        let res: Response;
        try {
          res = await f(url, { headers: { accept: 'application/json' } });
        } catch {
          continue;
        }
        if (!res.ok) continue;
        let json: DllamaResponse;
        try {
          json = (await res.json()) as DllamaResponse;
        } catch {
          continue;
        }
        for (const [key, val] of Object.entries(json.coins ?? {})) {
          if ((val.confidence ?? 1) < 0.5) continue;
          currentByMint.set(key.replace(/^solana:/, ''), val.price);
        }
      }
      // Apply the fetched current price to every recent bucket that's still
      // missing that mint.
      for (const [bucketTs, mints] of byBucket) {
        if (bucketTs < nowS - recentWindowS) continue;
        for (const m of mints) {
          const key = `${bucketTs}|${m}`;
          if (cache.has(key)) continue;
          const p = currentByMint.get(m);
          if (p !== undefined) {
            cache.set(key, p);
            fresh.push({ mint: m, bucketTs, price: p, source: 'defillama-current' });
          }
        }
      }
    }
  }

  // Persist newly fetched rows (best-effort, fire-and-forget shape but we
  // await so a real DB error surfaces in tests).
  if (store && fresh.length > 0) {
    await store.persist(fresh);
  }

  return {
    get(mint, timestamp) {
      if (USD_STABLE_MINTS.has(mint)) return 1.0;
      const b = timestamp - (timestamp % bucket);
      return cache.get(`${b}|${priceMint(mint)}`) ?? null;
    },
    rateLimited,
  };
}

// ─── Current-price cache (used by Dashboard) ────────────────────────────────

const CURRENT_TTL_MS = 5 * 60 * 1000;
const currentCache = new BoundedMap<string, { price: number; ts: number }>(10000); // mint-keyed; bound residency (DASH-005)

export interface FetchCurrentResult {
  prices: Map<string, number>;
  missing: string[];
}

export interface FetchCurrentOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
}

/**
 * Fetch latest USD prices for `mints` via DefiLlama coins/current.
 * Results cached for 5 minutes per (DefiLlama-keyed) mint. Native SOL
 * marker is mapped to wSOL for the lookup. Mints without a price returned
 * (or with confidence < 0.5) are reported in `missing`.
 */
export async function fetchCurrent(
  mints: readonly string[],
  opts: FetchCurrentOptions = {},
): Promise<FetchCurrentResult> {
  const now = opts.now ?? Date.now;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, PRICE_FETCH_TIMEOUT_MS);
  const base = opts.baseUrl ?? 'https://coins.llama.fi';
  const t = now();
  const prices = new Map<string, number>();
  const toFetchKeys = new Set<string>();
  const keyOf = (mint: string) => priceMint(mint);

  for (const m of mints) {
    if (USD_STABLE_MINTS.has(m)) {
      // USD-pegged stables → fixed $1.00 by policy, no DefiLlama call.
      prices.set(m, 1.0);
      continue;
    }
    const key = keyOf(m);
    const hit = currentCache.get(key);
    if (hit && t - hit.ts < CURRENT_TTL_MS) {
      prices.set(m, hit.price);
    } else {
      toFetchKeys.add(key);
    }
  }

  if (toFetchKeys.size > 0) {
    const arr = [...toFetchKeys];
    const CHUNK = 50;
    for (let i = 0; i < arr.length; i += CHUNK) {
      const slice = arr.slice(i, i + CHUNK);
      const url = `${base}/prices/current/${slice.map((m) => `solana:${m}`).join(',')}`;
      let res: Response;
      try {
        res = await f(url, { headers: { accept: 'application/json' } });
      } catch {
        continue;
      }
      if (!res.ok) continue;
      let json: DllamaResponse;
      try {
        json = (await res.json()) as DllamaResponse;
      } catch {
        continue;
      }
      for (const [k, val] of Object.entries(json.coins ?? {})) {
        if ((val.confidence ?? 1) < 0.5) continue;
        const mint = k.replace(/^solana:/, '');
        currentCache.set(mint, { price: val.price, ts: t });
      }
    }
    for (const m of mints) {
      if (prices.has(m)) continue;
      const cached = currentCache.get(keyOf(m));
      if (cached && t - cached.ts < CURRENT_TTL_MS) prices.set(m, cached.price);
    }
  }

  const missing = mints.filter((m) => !prices.has(m));
  return { prices, missing };
}

/** Internal: tests reset the in-memory cache between cases. */
export function _resetCurrentPriceCacheForTests(): void {
  currentCache.clear();
}
