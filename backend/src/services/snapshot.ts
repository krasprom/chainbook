/**
 * Wallet snapshot at a chosen date.
 *
 * Reconstructs the user's holdings as of `endOfDay(date)` UTC for the
 * requested wallets, using the same anchored strategy as the Performance
 * chart's timeseries:
 *
 *   balance(D) = balance_now − Σ(in-legs after D) + Σ(out-legs after D)
 *               (clamped ≥ 0)
 *
 * The current on-chain balance comes from Solana JSON-RPC via Helius
 * (cached). Mints that ever had a transfer in the user's history but
 * land at zero on D are dropped. Prices for D are DefiLlama historical
 * (end-of-day, stable mints pinned to $1).
 *
 * Out of scope (documented limitations, returned as-is):
 *   - DeFi positions held *on D* (Kamino / Meteora / Jupiter adapters
 *     only know the live state).
 *   - Discovered-only assets without any transfer history (we don't
 *     know whether they were present on D).
 */
import { sql, and, eq, inArray, type SQL } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { transfers, wallets } from '../db/schema.js';
import {
  prefetchPrices,
  USD_STABLE_MINTS,
  type FetchCurrentOptions,
} from '../adapters/prices.js';
import {
  getWalletBalances,
  type OnchainBalancesOptions,
} from '../adapters/onchain-balances.js';

export interface SnapshotHolding {
  mint: string;
  symbol: string | null;
  decimals: number;
  /** Reconstructed balance at end-of-day UTC, in native units (string for
   *  precision; matches the rest of the API). */
  balance: string;
  /** DefiLlama historical price at end-of-day (stable mints pinned to 1).
   *  Null when no datapoint within search-width. */
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
}

export interface SnapshotResponse {
  /** Echoed back as YYYY-MM-DD UTC. */
  date: string;
  walletIds: string[] | null;
  holdings: SnapshotHolding[];
  totals: { totalUsd: number; holdingsCount: number };
  /** True end-of-day boundary the server used (ISO). Useful for debugging
   *  off-by-one timezone confusion. */
  asOf: string;
  /** Limitations the UI surfaces under the table so users aren't surprised
   *  by missing DeFi-positions / discovered-only assets. Stable list. */
  caveats: string[];
}

export interface GetSnapshotParams {
  walletIds?: string[];
  /** UTC midnight of the requested day. Snapshot is taken at end-of-day. */
  date: Date;
  /** Test seam — overrides the on-chain RPC fetcher. */
  balanceOpts?: OnchainBalancesOptions;
  /** Test seam — overrides DefiLlama price fetcher. */
  priceOpts?: FetchCurrentOptions;
}

const SNAPSHOT_CAVEATS = [
  'DeFi positions held on this date are not included (Kamino / Meteora / Jupiter live state only).',
  'Tokens never seen in this wallet\'s transfer history are not included (airdrop / discovered-only).',
];

/** Add 24h-1ms — the canonical end-of-day boundary for a UTC date. */
function endOfDay(d: Date): Date {
  return new Date(d.getTime() + 86_400_000 - 1);
}

function fmtYmdUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function getSnapshot(
  userId: string,
  params: GetSnapshotParams,
): Promise<SnapshotResponse> {
  const db = getDb();
  const asOf = endOfDay(params.date);
  const dateStr = fmtYmdUtc(params.date);

  // Empty explicit filter → empty result. (Frontend uses `null` to mean
  // "all wallets"; only treat `[]` as explicit nothing.)
  if (params.walletIds && params.walletIds.length === 0) {
    return {
      date: dateStr,
      walletIds: [],
      holdings: [],
      totals: { totalUsd: 0, holdingsCount: 0 },
      asOf: asOf.toISOString(),
      caveats: SNAPSHOT_CAVEATS,
    };
  }

  // Reconstruction uses *all* legs — including spam/blocked/rent_overhead —
  // because they're real on-chain SOL/SPL movements, just hidden in the UI.
  // Same rationale as wallet-drift.ts; an anchored snapshot needs the full
  // movement story to subtract back to D correctly.
  const baseFilters = [eq(transfers.userId, userId)];
  if (params.walletIds && params.walletIds.length > 0) {
    baseFilters.push(inArray(transfers.walletId, params.walletIds));
  }

  // Per-mint stats:
  //   - flowAfter: net (in − out) AFTER end-of-day. Subtracting it from
  //                B_now walks the balance back to D.
  //   - flowUpTo: net (in − out) UP TO end-of-day. DB-only fallback when
  //                the on-chain anchor is unavailable (RPC error / no
  //                HELIUS_API_KEY) — same fallback timeseries uses.
  //   - everSeen: any leg at-or-before D, so mints first touched after D
  //                aren't included as zero rows.
  const afterRows = await db
    .select({
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      decimals: sql<number>`MAX(${transfers.decimals})`,
      flowAfter: sql<string>`COALESCE(SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END) FILTER (WHERE ${transfers.blockTime} > ${asOf}), 0)::text`,
      flowUpTo: sql<string>`COALESCE(SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END) FILTER (WHERE ${transfers.blockTime} <= ${asOf}), 0)::text`,
      everSeen: sql<boolean>`bool_or(${transfers.blockTime} <= ${asOf})`,
      walletIds: sql<string[]>`array_agg(DISTINCT ${transfers.walletId}::text)`,
    })
    .from(transfers)
    .where(and(...baseFilters))
    .groupBy(transfers.mint);

  // Drop mints that were never present on or before the snapshot date —
  // any post-D history alone doesn't establish the asset existed in the
  // wallet on D. (E.g., the user received a token first time on D+5.)
  const candidates = afterRows.filter((r) => r.everSeen);

  // Wallet addresses for the on-chain anchor.
  const walletRows = await db
    .select({ address: wallets.address })
    .from(wallets)
    .where(
      params.walletIds && params.walletIds.length > 0
        ? and(eq(wallets.userId, userId), inArray(wallets.id, params.walletIds))
        : eq(wallets.userId, userId),
    );

  // Sum on-chain balances per mint across the selected wallets. Fetch per wallet
  // in parallel (independent RPC calls); a failed wallet yields null and is
  // skipped, matching the old sequential loop. (DASH-004)
  const onchainByMint = new Map<string, number>();
  const balancesPerWallet = await Promise.all(
    walletRows.map(async (w) => {
      try {
        return await getWalletBalances(w.address, params.balanceOpts ?? {});
      } catch {
        return null;
      }
    }),
  );
  for (const balances of balancesPerWallet) {
    if (balances === null) continue;
    for (const [mint, units] of balances) {
      onchainByMint.set(mint, (onchainByMint.get(mint) ?? 0) + units);
    }
  }

  // Build per-mint reconstructed balance at end-of-day.
  // balance(D) = B_now − flowAfter   (since flowAfter = in − out after D)
  // Clamp ≥ 0; pagination caps / parser gaps in the *past* can otherwise
  // produce negatives.
  const holdingsRaw: Array<{
    mint: string;
    symbol: string | null;
    decimals: number;
    balance: number;
    walletIds: string[];
  }> = [];

  // When on-chain returned nothing at all we lost the anchor (no API key,
  // RPC error, etc.). Fall back to pure DB integration so the snapshot
  // is still meaningful — same behaviour as getTimeseries opening-balance
  // fallback.
  const anchorAvailable = onchainByMint.size > 0;

  for (const r of candidates) {
    const flowAfter = Number(r.flowAfter);
    const bNow = onchainByMint.get(r.mint);
    let bAtDay: number;
    if (bNow !== undefined) {
      bAtDay = bNow - flowAfter;
    } else if (anchorAvailable) {
      // Anchor came back but didn't include this mint → wallet currently
      // holds zero. Walking 0 backwards by `flowAfter` is the right move.
      bAtDay = -flowAfter;
    } else {
      // No anchor at all → integrate from −∞ up to D. Matches the
      // pre-anchor reconstruction path; can go negative on incomplete
      // history and gets clamped below.
      bAtDay = Number(r.flowUpTo);
    }
    if (bAtDay <= 0) continue;
    holdingsRaw.push({
      mint: r.mint,
      symbol: r.symbol,
      decimals: r.decimals,
      balance: bAtDay,
      walletIds: r.walletIds,
    });
  }

  // Historical prices for end-of-day. Stable-mint override applied below.
  const tsSec = Math.floor(asOf.getTime() / 1000);
  const mints = holdingsRaw.map((h) => h.mint);
  const priceTable = mints.length > 0
    ? await prefetchPrices(
        mints.map((m) => ({ mint: m, timestamp: tsSec })),
        // Default searchWidth ('12h') — narrower windows starved low-
        // liquidity LSTs (e.g. JSOL) of historical ticks.
        {
          ...(params.priceOpts?.fetchImpl ? { fetchImpl: params.priceOpts.fetchImpl } : {}),
          ...(params.priceOpts?.baseUrl ? { baseUrl: params.priceOpts.baseUrl } : {}),
        },
      )
    : null;

  let totalUsd = 0;
  const holdings: SnapshotHolding[] = holdingsRaw.map((h) => {
    const isStable = USD_STABLE_MINTS.has(h.mint);
    const rawPrice = priceTable?.get(h.mint, tsSec) ?? null;
    const priceUsd = isStable ? 1 : rawPrice;
    const valueUsd = priceUsd !== null ? h.balance * priceUsd : null;
    if (valueUsd !== null) totalUsd += valueUsd;
    return {
      mint: h.mint,
      symbol: isStable && !h.symbol ? 'USD' : h.symbol,
      decimals: h.decimals,
      balance: h.balance.toString(),
      priceUsd,
      valueUsd,
      walletIds: h.walletIds,
    };
  });

  // Largest USD first; unpriced rows go to the bottom.
  holdings.sort((a, b) => {
    const av = a.valueUsd ?? -Infinity;
    const bv = b.valueUsd ?? -Infinity;
    return bv - av;
  });

  return {
    date: dateStr,
    walletIds: params.walletIds ?? null,
    holdings,
    totals: { totalUsd, holdingsCount: holdings.length },
    asOf: asOf.toISOString(),
    caveats: SNAPSHOT_CAVEATS,
  };
}
