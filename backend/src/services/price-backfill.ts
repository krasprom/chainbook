/**
 * Price backfill — refetches `transfers.price_usd` for rows that landed in
 * the DB with NULL (typically because DefiLlama hadn't indexed the block
 * yet at sync time, or the historical query came back empty for a
 * low-liquidity LST). Goes through the regular `prefetchPrices` machinery,
 * so the shared `price_history` cache, USD-stable pinning and
 * `/prices/current/` fresh-tx fallback all apply.
 *
 * Two callers:
 *   1. `runSync` — bounded to the last `recentDays` window so every sync
 *      cheaply catches up rows DefiLlama just indexed without scanning
 *      years of history.
 *   2. `POST /api/wallets/:id/backfill-prices` — unbounded, user-initiated
 *      from Settings → Wallets when they want a full sweep.
 */
import { and, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { transfers, priceMisses } from '../db/schema.js';
import { prefetchPrices, USD_STABLE_MINTS, type PrefetchPricesOptions } from '../adapters/prices.js';
import { fetchCoingeckoHistorical, type CoingeckoOptions } from '../adapters/coingecko.js';

export interface BackfillPricesOptions {
  /** Only consider rows whose blockTime is ≥ this date. Omit for full sweep. */
  since?: Date;
  /** Sanity cap on rows pulled in one call. Default 100_000. */
  maxRows?: number;
}

export interface BackfillPricesResult {
  scanned: number;
  updated: number;
  /** True if the run stopped early because DefiLlama rate-limited us. */
  rateLimited?: boolean;
}

const BUCKET_SECONDS = 300;

export async function backfillPricesForWallet(
  userId: string,
  walletId: string,
  opts: BackfillPricesOptions = {},
): Promise<BackfillPricesResult> {
  const db = getDb();
  const maxRows = opts.maxRows ?? 100_000;

  const whereClauses = [
    eq(transfers.userId, userId),
    eq(transfers.walletId, walletId),
    isNull(transfers.priceUsd),
  ];
  if (opts.since) whereClauses.push(gte(transfers.blockTime, opts.since));

  const rows = await db
    .select({
      id: transfers.id,
      mint: transfers.mint,
      blockTime: transfers.blockTime,
    })
    .from(transfers)
    .where(and(...whereClauses))
    .limit(maxRows);

  if (rows.length === 0) return { scanned: 0, updated: 0 };

  // Pin USD-stables upfront in one UPDATE. Defensive — the sync path
  // already pins them via USD_STABLE_MINTS, but a settings-restore that
  // re-imports old transfers could leave stragglers.
  const stableIds: string[] = [];
  const nonStableRows: Array<{ id: string; mint: string; blockTime: Date }> = [];
  for (const r of rows) {
    if (USD_STABLE_MINTS.has(r.mint)) stableIds.push(r.id);
    else nonStableRows.push(r);
  }

  let updated = 0;
  if (stableIds.length > 0) {
    const CHUNK = 1000;
    for (let i = 0; i < stableIds.length; i += CHUNK) {
      await db
        .update(transfers)
        .set({ priceUsd: '1' })
        .where(inArray(transfers.id, stableIds.slice(i, i + CHUNK)));
    }
    updated += stableIds.length;
  }

  if (nonStableRows.length === 0) return { scanned: rows.length, updated };

  const pairs = nonStableRows.map((r) => ({
    mint: r.mint,
    timestamp: Math.floor(r.blockTime.getTime() / 1000),
  }));
  // Bail out of the DefiLlama fetch once it's clearly throttling us, so a full
  // sweep can't crawl into the minutes (and the async job can finish + report).
  const priceTable = await prefetchPrices(pairs, { bucketSeconds: BUCKET_SECONDS, abortOn429Streak: 5 });

  // Group rows by (mint, bucketStart) so each found price → one UPDATE
  // touching every row that shares the bucket. Cuts queries from O(rows)
  // to O(unique buckets).
  interface Group {
    mint: string;
    bucketStart: number;
    rowIds: string[];
  }
  const groups = new Map<string, Group>();
  for (const r of nonStableRows) {
    const ts = Math.floor(r.blockTime.getTime() / 1000);
    const bucketStart = ts - (ts % BUCKET_SECONDS);
    const key = `${r.mint}|${bucketStart}`;
    let g = groups.get(key);
    if (!g) {
      g = { mint: r.mint, bucketStart, rowIds: [] };
      groups.set(key, g);
    }
    g.rowIds.push(r.id);
  }

  const CHUNK = 1000;
  for (const g of groups.values()) {
    const price = priceTable.get(g.mint, g.bucketStart);
    if (price == null) continue;
    const priceStr = String(price);
    for (let i = 0; i < g.rowIds.length; i += CHUNK) {
      await db
        .update(transfers)
        .set({ priceUsd: priceStr })
        .where(inArray(transfers.id, g.rowIds.slice(i, i + CHUNK)));
    }
    updated += g.rowIds.length;
  }

  return { scanned: rows.length, updated, rateLimited: priceTable.rateLimited ?? false };
}

export interface ResolvePriceResult {
  resolved: number;
  priceUsd?: string;
  /** Why nothing was written when resolved === 0.
   *  - `already_priced`: the row's price_usd is no longer NULL (race with sync or an earlier Pull).
   *  - `no_price`: DefiLlama returned no usable datapoint (low-confidence, missing tick, or rate-limited).
   *  Frontend distinguishes them to decide whether to keep retrying or auto-cancel a bulk run. */
  reason?: 'already_priced' | 'no_price';
}

// Backfill the historical USD price for the unpriced transfers of one
// (signature, mint) — the per-row "Pull price" action behind
// POST /api/reports/resolve-price. Writes transfers.price_usd so the price
// shows up everywhere (export, dashboard, snapshot), not just the export.
// `priceOpts` is a test seam forwarded to prefetchPrices.
export async function resolveTransferPrices(
  userId: string,
  args: { signature: string; mint: string },
  priceOpts: PrefetchPricesOptions = {},
): Promise<ResolvePriceResult> {
  const db = getDb();
  const rows = await db
    .select({ id: transfers.id, mint: transfers.mint, blockTime: transfers.blockTime })
    .from(transfers)
    .where(and(
      eq(transfers.userId, userId),
      eq(transfers.signature, args.signature),
      eq(transfers.mint, args.mint),
      isNull(transfers.priceUsd),
    ));
  if (rows.length === 0) return { resolved: 0, reason: 'already_priced' };

  // Defensive: a stablecoin should never reach here (it's never no_price),
  // but keep the service correct standalone.
  if (USD_STABLE_MINTS.has(args.mint)) {
    await db.update(transfers).set({ priceUsd: '1' }).where(inArray(transfers.id, rows.map((r) => r.id)));
    return { resolved: rows.length, priceUsd: '1' };
  }

  const tsOf = (bt: Date): number => Math.floor(bt.getTime() / 1000);
  const pairs = rows.map((r) => ({ mint: r.mint, timestamp: tsOf(r.blockTime) }));
  const table = await prefetchPrices(pairs, { bucketSeconds: BUCKET_SECONDS, ...priceOpts });

  // ≤ a handful of legs per (signature, mint) — per-row UPDATE is fine here.
  let resolved = 0;
  let priceUsd: string | undefined;
  for (const r of rows) {
    const price = table.get(r.mint, tsOf(r.blockTime));
    if (price == null) continue;
    const p = String(price);
    await db.update(transfers).set({ priceUsd: p }).where(eq(transfers.id, r.id));
    resolved += 1;
    priceUsd ??= p;
  }
  if (resolved === 0) return { resolved: 0, reason: 'no_price' };
  return { resolved, priceUsd };
}

export interface BulkResolveTarget { signature: string; mint: string }
export interface BulkResolveResult {
  /** Targets that now carry a price (newly written OR already-priced). */
  priced: number;
  /** Targets DefiLlama had no usable datapoint for. */
  noPrice: number;
  /** Total targets considered. */
  total: number;
  /** True if DefiLlama clearly rate-limited us mid-run. */
  rateLimited: boolean;
}

// Bulk variant of resolveTransferPrices: one prefetchPrices over ALL targets'
// (mint, bucket) pairs + grouped UPDATEs, instead of one HTTP round-trip per
// (signature, mint) from the frontend worker-pool. Collapses N small DefiLlama
// batches into the minimum number of provider calls and N×legs UPDATEs into
// one-per-(mint,bucket). The 429-abort streak still applies so a throttled run
// reports rateLimited rather than crawling for minutes.
// A (mint, bucket) whose miss is older than this is retried (a mem/airdrop coin
// may finally get indexed). (PRICE-001)
const PRICE_MISS_TTL_MS = 7 * 24 * 3600 * 1000;

/** Fresh (mint, bucket) pairs that all providers recently had no price for. */
async function loadFreshPriceMisses(mints: string[], now: () => number = Date.now): Promise<Set<string>> {
  if (mints.length === 0) return new Set();
  const db = getDb();
  const cutoff = new Date(now() - PRICE_MISS_TTL_MS);
  const out = new Set<string>();
  for (let i = 0; i < mints.length; i += 500) {
    const rows = await db
      .select({ mint: priceMisses.mint, bucketTs: priceMisses.bucketTs })
      .from(priceMisses)
      .where(and(inArray(priceMisses.mint, mints.slice(i, i + 500)), gte(priceMisses.fetchedAt, cutoff)));
    for (const r of rows) out.add(`${r.mint}|${r.bucketTs}`);
  }
  return out;
}

/** Record/refresh genuine no-data (mint, bucket) misses. Callers MUST NOT call
 *  this on a rate-limited run — that's transient, not "no price exists". */
async function recordPriceMisses(keys: Array<{ mint: string; bucketTs: number }>, now: () => number = Date.now): Promise<void> {
  if (keys.length === 0) return;
  const db = getDb();
  const at = new Date(now());
  const seen = new Set<string>();
  const rows = keys
    .filter((k) => { const kk = `${k.mint}|${k.bucketTs}`; if (seen.has(kk)) return false; seen.add(kk); return true; })
    .map((k) => ({ mint: k.mint, bucketTs: k.bucketTs, fetchedAt: at }));
  for (let i = 0; i < rows.length; i += 500) {
    await db
      .insert(priceMisses)
      .values(rows.slice(i, i + 500))
      .onConflictDoUpdate({ target: [priceMisses.mint, priceMisses.bucketTs], set: { fetchedAt: at } });
  }
}

/** Test seam: clear the persistent price-miss cache. */
export async function _clearPriceMissesForTests(): Promise<void> {
  await getDb().delete(priceMisses);
}

export async function resolveTransferPricesBulk(
  userId: string,
  targets: readonly BulkResolveTarget[],
  priceOpts: PrefetchPricesOptions = {},
  coingeckoOpts?: CoingeckoOptions,
): Promise<BulkResolveResult> {
  const db = getDb();
  const total = targets.length;
  if (total === 0) return { priced: 0, noPrice: 0, total: 0, rateLimited: false };

  // Dedup (signature, mint) — the frontend can pass repeats across pages.
  const seen = new Set<string>();
  const uniq: BulkResolveTarget[] = [];
  for (const t of targets) {
    const k = `${t.signature}|${t.mint}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(t);
  }

  // Pull every unpriced leg for these (signature, mint) pairs in one query.
  // Build an OR of (signature=… AND mint=…) per pair; chunk to keep the
  // statement size sane for very large target lists.
  const tsOf = (bt: Date): number => Math.floor(bt.getTime() / 1000);
  interface Leg { id: string; signature: string; mint: string; blockTime: Date }
  const legs: Leg[] = [];
  const PAIR_CHUNK = 500;
  for (let i = 0; i < uniq.length; i += PAIR_CHUNK) {
    const slice = uniq.slice(i, i + PAIR_CHUNK);
    const orClauses = slice.map((t) =>
      and(eq(transfers.signature, t.signature), eq(transfers.mint, t.mint)),
    );
    const rows = await db
      .select({ id: transfers.id, signature: transfers.signature, mint: transfers.mint, blockTime: transfers.blockTime })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), isNull(transfers.priceUsd), or(...orClauses)));
    for (const r of rows) legs.push(r);
  }

  // Targets whose legs are all already priced count as "priced" (matching the
  // per-item already_priced outcome) so the headline summary stays honest.
  const pricedPairs = new Set<string>();
  const unresolvedPairs = new Set(uniq.map((t) => `${t.signature}|${t.mint}`));

  // Pin stables in one UPDATE, mark their pairs priced.
  const stableLegIds: string[] = [];
  const nonStableLegs: Leg[] = [];
  for (const leg of legs) {
    if (USD_STABLE_MINTS.has(leg.mint)) {
      stableLegIds.push(leg.id);
      pricedPairs.add(`${leg.signature}|${leg.mint}`);
    } else {
      nonStableLegs.push(leg);
    }
  }
  const CHUNK = 1000;
  if (stableLegIds.length > 0) {
    for (let i = 0; i < stableLegIds.length; i += CHUNK) {
      await db.update(transfers).set({ priceUsd: '1' }).where(inArray(transfers.id, stableLegIds.slice(i, i + CHUNK)));
    }
  }

  // Skip (mint, bucket) pairs a recent run already confirmed have no price
  // anywhere, so a repeat "Pull all" doesn't re-hit the providers for dead
  // mem/airdrop mints. Skipped legs stay unpriced → counted as noPrice. (PRICE-001)
  const bucketOf = (bt: Date): number => { const ts = tsOf(bt); return ts - (ts % BUCKET_SECONDS); };
  const knownMiss = await loadFreshPriceMisses([...new Set(nonStableLegs.map((l) => l.mint))]);
  const fetchableLegs = nonStableLegs.filter((l) => !knownMiss.has(`${l.mint}|${bucketOf(l.blockTime)}`));

  let rateLimited = false;
  if (fetchableLegs.length > 0) {
    const pairs = fetchableLegs.map((r) => ({ mint: r.mint, timestamp: tsOf(r.blockTime) }));
    const table = await prefetchPrices(pairs, { bucketSeconds: BUCKET_SECONDS, abortOn429Streak: 5, ...priceOpts });
    rateLimited = table.rateLimited ?? false;

    // Group legs by (mint, bucketStart) → one UPDATE per group.
    interface Group { mint: string; bucketStart: number; legs: Leg[] }
    const groups = new Map<string, Group>();
    for (const leg of fetchableLegs) {
      const ts = tsOf(leg.blockTime);
      const bucketStart = ts - (ts % BUCKET_SECONDS);
      const key = `${leg.mint}|${bucketStart}`;
      let g = groups.get(key);
      if (!g) { g = { mint: leg.mint, bucketStart, legs: [] }; groups.set(key, g); }
      g.legs.push(leg);
    }
    const stillUnpriced: Group[] = [];
    for (const g of groups.values()) {
      const price = table.get(g.mint, g.bucketStart);
      if (price == null) { stillUnpriced.push(g); continue; }
      const priceStr = String(price);
      const ids = g.legs.map((l) => l.id);
      for (let i = 0; i < ids.length; i += CHUNK) {
        await db.update(transfers).set({ priceUsd: priceStr }).where(inArray(transfers.id, ids.slice(i, i + CHUNK)));
      }
      for (const l of g.legs) pricedPairs.add(`${l.signature}|${l.mint}`);
    }

    // Secondary source: CoinGecko for mints DefiLlama couldn't price. Disabled
    // without COINGECKO_API_KEY (returns nothing, no request). Bounded per run —
    // demo tier is per-contract + heavily rate-limited, so a big backfill can't
    // hang on it; the untried mints are picked up on the next Pull all.
    // Tests inject key/fetch via coingeckoOpts; prod reads env.
    const cgKey = coingeckoOpts?.apiKey ?? process.env['COINGECKO_API_KEY'];
    if (cgKey && stillUnpriced.length > 0) {
      // One representative pair per unpriced mint (dedup — CoinGecko is per-mint).
      const seenMint = new Set<string>();
      const cgPairs: Array<{ mint: string; timestamp: number }> = [];
      for (const g of stillUnpriced) {
        if (seenMint.has(g.mint)) continue;
        seenMint.add(g.mint);
        cgPairs.push({ mint: g.mint, timestamp: g.bucketStart });
      }
      const maxMints = coingeckoOpts?.maxMints ?? Number(process.env['COINGECKO_MAX_MINTS'] ?? 25);
      const cgPrices = await fetchCoingeckoHistorical(cgPairs, { ...coingeckoOpts, apiKey: cgKey, maxMints });
      for (const g of stillUnpriced) {
        const price = cgPrices.get(g.mint);
        if (price == null) continue;
        const priceStr = String(price);
        const ids = g.legs.map((l) => l.id);
        for (let i = 0; i < ids.length; i += CHUNK) {
          await db.update(transfers).set({ priceUsd: priceStr }).where(inArray(transfers.id, ids.slice(i, i + CHUNK)));
        }
        for (const l of g.legs) pricedPairs.add(`${l.signature}|${l.mint}`);
      }
    }

    // Record genuine no-data (mint, bucket) groups so a future "Pull all" skips
    // them. NEVER on a rate-limited run — that's transient, not "no price". (PRICE-001)
    if (!rateLimited) {
      const missKeys: Array<{ mint: string; bucketTs: number }> = [];
      for (const g of groups.values()) {
        if (!g.legs.some((l) => pricedPairs.has(`${l.signature}|${l.mint}`))) {
          missKeys.push({ mint: g.mint, bucketTs: g.bucketStart });
        }
      }
      await recordPriceMisses(missKeys);
    }
  }

  // A pair with NO unpriced legs at query time is already priced (race with a
  // prior pull or sync) — fold it into priced, not noPrice. Build the leg
  // pair-key set once (O(legs)) so this is O(pairs) lookup, not O(pairs×legs) —
  // at the 50k-target cap the nested scan was ~2.5e9 ops on the request thread.
  const legPairKeys = new Set(legs.map((l) => `${l.signature}|${l.mint}`));
  for (const k of unresolvedPairs) {
    if (!legPairKeys.has(k)) pricedPairs.add(k);
  }

  // Report against the de-duplicated pair count so priced + noPrice === total.
  const uniqTotal = uniq.length;
  const priced = pricedPairs.size;
  return { priced, noPrice: uniqTotal - priced, total: uniqTotal, rateLimited };
}
