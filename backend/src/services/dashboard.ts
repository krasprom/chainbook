/**
 * Dashboard aggregation service.
 *
 * Reconstructs the user's current holdings and historical time series
 * directly from the `transfers` table — no separate snapshot store. Live
 * USD prices come from adapters/prices.fetchCurrent (5min TTL cache).
 */
import { sql, and, eq, inArray, notInArray, type SQL } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { transfers, wallets, tokenMetadata } from '../db/schema.js';
import { BoundedMap } from '../lib/bounded-map.js';
import {
  fetchCurrent,
  prefetchPrices,
  USD_STABLE_MINTS,
  type FetchCurrentOptions,
} from '../adapters/prices.js';
import {
  getWalletAtasRich,
  getWalletBalances,
  type OnchainBalancesOptions,
} from '../adapters/onchain-balances.js';
import { createHeliusClient, type HeliusBalancesResponse } from '../adapters/helius.js';
import { SOL_MINT_NORMALIZED, WSOL_MINT } from '../adapters/helius-types.js';
import { prefetchJupiterTokenInfo } from '../adapters/jupiter-verified.js';
import { epochForSlot } from '../lib/solana-epoch.js';
import { SYSTEM_HIDDEN_TYPES } from '../lib/system-tx-types.js';
import {
  getStakeAccounts,
  type FetchStakeOptions,
  type StakeAccount,
} from '../adapters/stake-accounts.js';
import { resolveIdentities, type ResolveOptions } from './identity.js';
import { lookupKnownAddresses } from './known-addresses.js';
import { contacts, contactAddresses } from '../db/schema.js';
import {
  createKaminoClient,
  type KaminoClient,
} from '../adapters/kamino.js';
import type {
  KaminoPosition,
  KaminoLendKind,
  KaminoPositionKind,
} from '../adapters/kamino-types.js';
import {
  createMeteoraClient,
  type MeteoraClient,
} from '../adapters/meteora.js';
import type {
  MeteoraPosition,
  MeteoraPositionKind,
} from '../adapters/meteora-types.js';
import {
  createJupiterClient,
  type JupiterClient,
} from '../adapters/jupiter.js';
import type {
  JupiterPosition,
  JupiterPositionKind,
} from '../adapters/jupiter-types.js';

export interface Holding {
  mint: string;
  symbol: string | null;
  decimals: number;
  balance: string;          // numeric, postgres precision preserved
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
  /** 'ledger' = reconstructed from our transfers (with our masking applied),
   *  'onchain' = discovered via Helius /balances but never seen in transfers
   *  (likely an airdrop or a not-yet-synced inflow). */
  source: 'ledger' | 'onchain';
  /** Logo URL from Helius, when available — for nicer asset selectors. */
  logoUri: string | null;
  /** Mint's USD price 24h ago, via DefiLlama historical. Null when missing
   *  (DefiLlama didn't return data within searchWidth). */
  priceUsd24hAgo: number | null;
  /** 24h price change %, computed from priceUsd vs priceUsd24hAgo when both
   *  are present. Null otherwise. */
  delta24hPct: number | null;
  /** USD net flow into/out of this mint across the user's wallets over the
   *  last 30 days. Sums (amount * sign * priceUsd) over visible transfers
   *  with a priced row. Null when the mint had no priced legs in the window. */
  netFlow30dUsd: number | null;
  /** Jupiter verified-tokens index status.
   *    - `true`: present in Jupiter index (proxy for "vetted token").
   *    - `false`: absent from the index — likely scam / airdrop dust or
   *      brand-new low-volume mint. Frontend renders a warning + link to
   *      verified.jup.ag/dashboard/<mint> so the user can inspect.
   *    - `null`/absent: not yet checked (Jupiter API unreachable, skipped,
   *      or synthetic mint like `__kamino__:` / `__jupiter__:`).
   *  Stamped post-hoc by a single batch lookup after the holdings array
   *  is built — see the `prefetchJupiterTokenInfo` pass in getHoldings. */
  isJupiterVerified?: boolean | null;
  /** DeFi positions that contribute to (or net against) this mint's balance.
   *  Populated by the Kamino and Meteora integrations when a wallet has a
   *  vault holding, CLMM strategy, or DLMM/DAMM v2/m3m3 position whose
   *  underlying is this mint. The figures are the USD value attributable
   *  to the position; the unit balance in `balance` already includes any
   *  underlying-folded amounts. */
  defiSources?: Array<{
    protocol: 'kamino' | 'meteora' | 'jupiter' | 'stake';
    /** Position kind. For `protocol: 'stake'` this is `'stake_account'` —
     *  native Solana stake accounts folded into the underlying SOL row. */
    kind: KaminoPositionKind | MeteoraPositionKind | JupiterPositionKind | 'stake_account';
    valueUsd: number;
    /** Wallet whose position contributes this leg — lets the UI group the
     *  tooltip by wallet. */
    walletId: string;
    /** Native-unit amount of THIS mint inside the position (deposit amount
     *  for klend_supply, claimable underlying for kvault, leg amount for
     *  clmm, staked amount for farm_stake / m3m3_stake, tokenX/Y for DLMM,
     *  tokenA/B for DAMM v2). For obligation rows on a synthetic mint,
     *  this is the obligation's net underlying amount when representable
     *  (currently 0). */
    nativeAmount: number;
    /** Human-readable identifier of the position (market name, vault label,
     *  DEX+strategy, lbPair, pool, etc). Drives the UI tooltip on the
     *  Portfolio table. */
    label: string;
  }>;
  /** Synthetic Kamino-only metadata. Only set when `mint` starts with
   *  `__kamino__:` — these rows represent obligations whose net account
   *  value cannot be cleanly attributed to a single mint (multiply / long /
   *  short / borrow). */
  kaminoMeta?: {
    obligationAddress: string;
    market: string;
    marketName: string | null;
    kind: KaminoLendKind;
    tagLabel: string;
    ltv: number | null;
    liquidationLtv: number | null;
    deposits: Array<{ mint: string; amount: string; usd: number }>;
    borrows: Array<{ mint: string; amount: string; usd: number }>;
  };
}

export interface HoldingsResponse {
  holdings: Holding[];
  totals: { totalUsd: number; holdingsCount: number };
  priceErrors: string[];
  pricedAt: string;
  /** Mints the user once held but currently shows balance ≤ 0 (sold out,
   *  or pre-sync residual). Used to populate the AssetSelect 'Historical'
   *  group so the user can chart any asset they ever touched. */
  historicalMints: { mint: string; symbol: string | null }[];
}

// ─── Helius /balances default fetcher (TTL cache, lazy-init client) ────────

const HELIUS_BAL_TTL_MS = 3 * 60 * 1000;
const heliusBalCache = new BoundedMap<string, { data: HeliusBalancesResponse; ts: number }>(5000); // address-keyed; bound residency (DASH-005)

function makeDefaultHeliusBalancesFetcher(): (addr: string) => Promise<HeliusBalancesResponse | null> {
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  if (!apiKey) return async () => null;
  const walletProxyUrl = process.env['HELIUS_WALLET_PROXY_URL'] || undefined;
  const client = createHeliusClient({ apiKey, ...(walletProxyUrl ? { walletProxyUrl } : {}) });
  return async (addr: string) => {
    const hit = heliusBalCache.get(addr);
    const now = Date.now();
    if (hit && now - hit.ts < HELIUS_BAL_TTL_MS) return hit.data;
    try {
      const data = await client.getBalances({ wallet: addr });
      heliusBalCache.set(addr, { data, ts: now });
      return data;
    } catch {
      return null;
    }
  };
}

/** Internal: tests reset the in-memory Helius balance cache. */
export function _resetHeliusBalanceCacheForTests(): void {
  heliusBalCache.clear();
}

/** Aggregation mask shared with /transfers default view. */
const visibleMask = and(
  eq(transfers.visible, true),
  eq(transfers.isSpam, false),
  eq(transfers.isBlocked, false),
  eq(transfers.isRentOverhead, false),
  notInArray(transfers.type, SYSTEM_HIDDEN_TYPES),
);

/**
 * SQL-side override: USD-pegged stable mints always price at 1.00 even when
 * `transfers.price_usd` is NULL or drifted (oracle gap, missing DefiLlama
 * datapoint, pre-pin sync). Used in aggregations so counterparties
 * leaderboard / 30d flow / etc. don't drop legs that the UI displays as
 * `amount × $1` via the same override on the frontend.
 */
const STABLE_MINT_LIST = sql.join(
  [...USD_STABLE_MINTS].map((m) => sql`${m}`),
  sql`, `,
);
const effectivePrice = sql<string>`CASE WHEN ${transfers.mint} IN (${STABLE_MINT_LIST}) THEN 1::numeric ELSE ${transfers.priceUsd} END`;
/** Filter: legs that have a usable price — either DB priceUsd is set OR the
 *  mint is in the stablecoin override set (always priced 1.00). */
const hasEffectivePrice = sql`(${transfers.mint} IN (${STABLE_MINT_LIST}) OR ${transfers.priceUsd} IS NOT NULL)`;

// Allowlist of "actually-p2p" Helius tx types — only these stay in the
// main counterparties list by default. Everything else (SWAP, FLASH_*,
// WITHDRAW/DEPOSIT, BORROW/REPAY, STAKE_*, CLOSE_ACCOUNT, NFT_LISTING /
// BUY_NFT / etc., COMPRESSED_NFT_MINT…) means the counterparty is a
// program PDA / vault / aggregator and goes to the routers list.
//
// SOL_TRANSFER (native lamports) and SPL_TRANSFER (fungible tokens) are
// the same wallet-to-wallet primitive as TRANSFER under different Helius
// labels — `routes/auth.ts` and `RulesTab.vue` group them together.
// UNKNOWN is intentionally treated as p2p — when Helius can't classify,
// we don't have signal to call it system, so we don't reclassify the user.
const EXTERNAL_TX_TYPES = [
  'TRANSFER',
  'TRANSFER_CHECKED',
  'SOL_TRANSFER',
  'SPL_TRANSFER',
  'NFT_TRANSFER',
  'UNKNOWN',
];

// Address-level signal: any counterparty whose label resolves to one of
// these protocol categories (curated seed) is a router/aggregator/PDA, not
// an external entity, even when it shows up in plain TRANSFER legs (e.g.
// Raydium Authority / Jupiter Aggregator can receive a direct token
// transfer outside a SWAP envelope). The 'wallet' category — reserved for
// known external wallets like CEX hot wallets — is intentionally absent.
const ROUTER_KNOWN_CATEGORIES = new Set([
  'dex',
  'staking',
  'lending',
  'perps',
  'bridge',
  'nft',
  'system',
]);

export interface GetHoldingsOptions {
  /** Test seam — if provided, replaces the live Helius client call. */
  fetchHeliusBalances?: (walletAddress: string) => Promise<HeliusBalancesResponse | null>;
  /** Disable on-chain enrichment entirely (tests, or if HELIUS_API_KEY missing). */
  enrichWithHelius?: boolean;
  /** Test seam — if provided, replaces the Solana-RPC fallback used to
   *  anchor ledger balances for mints Helius `/balances` doesn't cover
   *  (it omits zero-balance ATAs). Should return ALL ATAs the wallet
   *  owns including zero-balance ones. Return null to skip the fallback
   *  entirely (tests that don't care about it). */
  fetchOnchainBalances?:
    | ((walletAddress: string) => Promise<Map<string, number> | null>)
    | null;
  /** Test seam — if provided, replaces the rich Solana-RPC ATA discovery
   *  used as the Pass 1.5 fallback when Helius `/balances` is unavailable
   *  (Cloudflare WAF block on the prod IP, network outage, etc.). Returns
   *  per-mint units + decimals. `null` disables the fallback entirely.
   *  When unset, defaults to live `getWalletAtasRich`. */
  fetchOnchainAtasRich?:
    | ((walletAddress: string) => Promise<Map<string, { units: number; decimals: number }> | null>)
    | null;
  /** Test seam — replaces the Jupiter verified-tokens batch lookup. Returns
   *  a Map keyed by mint with `null` for unverified / unknown tokens.
   *  Pass `null` to skip the lookup entirely (keeps `isJupiterVerified`
   *  as the default `null` on every holding). When unset, defaults to
   *  the live `prefetchJupiterTokenInfo`. */
  fetchJupiterVerified?:
    | ((mints: readonly string[]) => Promise<Map<string, { isVerified: boolean } | null>>)
    | null;
  /** Test seam — if provided, replaces the live Kamino client. */
  kaminoClient?: KaminoClient;
  /** Disable Kamino enrichment entirely. Defaults to env KAMINO_ENABLED;
   *  unset env = enabled. */
  kaminoEnabled?: boolean;
  /** Test seam — if provided, replaces the live Meteora client. */
  meteoraClient?: MeteoraClient;
  /** Disable Meteora enrichment entirely. Defaults to env METEORA_ENABLED;
   *  unset env = enabled. */
  meteoraEnabled?: boolean;
  /** Test seam — if provided, replaces the live Jupiter client. */
  jupiterClient?: JupiterClient;
  /** Disable Jupiter enrichment entirely. Defaults to env JUPITER_ENABLED;
   *  unset env = enabled. */
  jupiterEnabled?: boolean;
  /** Test seam — replaces the live stake-account fetch used to fold
   *  delegated SOL into the SOL Holding row. Should return all stake
   *  accounts whose withdrawer authority is the wallet. `null` disables
   *  stake folding entirely (unit tests). When unset, defaults to live
   *  `getStakeAccounts`. */
  fetchStakeAccounts?:
    | ((walletAddress: string) => Promise<StakeAccount[]>)
    | null;
}

/** Synthetic mint prefix for Kamino obligations whose net value cannot be
 *  attributed to a single underlying mint (multiply / long / short /
 *  borrow). These rows are excluded from real-mint asset selectors on the
 *  frontend. */
const KAMINO_SYNTHETIC_MINT_PREFIX = '__kamino__:';
/** Synthetic mint prefix for Jupiter perp positions whose net value lives
 *  on the side mint (SOL/BTC/ETH) but the *exposure* is signed (long = +,
 *  short = −) and not foldable into the side mint's spot Holding without
 *  confusing the user. We surface perps as their own synthetic rows. */
const JUPITER_SYNTHETIC_MINT_PREFIX = '__jupiter__:';

function makeDefaultKaminoClient(): KaminoClient | null {
  const apiKey = process.env['HELIUS_API_KEY'];
  if (!apiKey) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  try {
    return createKaminoClient({ rpcUrl });
  } catch {
    return null;
  }
}

function makeDefaultMeteoraClient(): MeteoraClient | null {
  const apiKey = process.env['HELIUS_API_KEY'];
  if (!apiKey) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  try {
    return createMeteoraClient({ rpcUrl });
  } catch {
    return null;
  }
}

function makeDefaultJupiterClient(): JupiterClient | null {
  const apiKey = process.env['HELIUS_API_KEY'];
  if (!apiKey) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  // Separate knob for the perps branch — public API, no documented quota.
  // Lets us surgically disable on rate-limit incidents without dropping
  // limit_order / dca branches. Default on.
  const perpsEnabled = process.env['JUPITER_PERPS_ENABLED'] !== 'false';
  try {
    return createJupiterClient({ rpcUrl, perpsEnabled });
  } catch {
    return null;
  }
}

/**
 * Wraps a per-wallet DeFi-adapter call (Kamino / Meteora / Jupiter) so a
 * slow / rate-limited third-party API can't block `/api/dashboard/holdings`
 * indefinitely. On 2026-05-23 Kamino's `api.kamino.finance/kswap/batch-token-prices`
 * started returning Cloudflare 1015 (rate limit) for our new prod IP; the
 * Kamino SDK retried internally, dragging the dashboard endpoint to 1.8min.
 *
 * Each protocol gets ~8s. Adapters are cached per-wallet inside themselves
 * (60s TTL), so a hit fan-out is the slow path. If we time out, the wallet's
 * positions silently drop to an empty array — same shape as the existing
 * catch branch. The dashboard renders without that protocol's positions
 * instead of hanging.
 */
// 15s — comfortably above the steady-state RPC fan-out (warm SDK +
// cache hit is < 1s) but tolerant of transient Helius hiccups and the
// first request after a backend restart where DeFi SDK eval bytes are
// still streaming from disk. defi-prewarm.ts trims most of that cold-
// start tax already; 15s is the belt-and-suspenders ceiling.
const DEFI_ADAPTER_TIMEOUT_MS = 15000;
// On-chain RPC paths (stake, balances) get a tighter ceiling than the DeFi
// SDKs, which legitimately take longer to fan out across protocols.
const ONCHAIN_TIMEOUT_MS = 10000;

// Negative cache for DeFi-adapter misses (timeout or error). Because the race
// never cancels the loser, a slow getProgramAccounts keeps hammering the shared
// Helius key for its full ~2min — and every dashboard request used to re-launch
// it from scratch (misses aren't written to the adapters' own success-only 60s
// cache). We remember a (protocol, wallet) miss for a short TTL and short-
// circuit to the fallback, so a persistently-slow wallet stops re-loading RPC
// on every poll. Shorter than the adapters' 60s success TTL: if the timed-out
// call eventually finishes and warms that cache, we want to retry soon enough
// to pick up the warm hit.
const DEFI_NEGATIVE_TTL_MS = 45_000;
const defiMissCache = new BoundedMap<string, number>(5000); // (protocol|address)-keyed; bound residency (DASH-005)

// Generic timeout wrapper: resolve to `fallback` if `call` doesn't settle
// within `ms`, always clearing the timer so a fast success doesn't leak it.
// Used for the on-chain RPC paths (stake, balances) that lack the DeFi
// adapters' negative cache but can still hang on a stalled Helius RPC — without
// this, a single slow getProgramAccounts blocks /holdings, /stake, /timeseries
// for the full socket timeout.
async function withTimeout<T>(call: () => Promise<T>, ms: number, fallback: T, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[dashboard] ${label} timed out after ${ms}ms`);
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function defiCallWithTimeout<T>(
  protocol: 'kamino' | 'meteora' | 'jupiter',
  walletAddress: string,
  call: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const missKey = `${protocol}:${walletAddress}`;
  const missAt = defiMissCache.get(missKey);
  if (missAt !== undefined && Date.now() - missAt < DEFI_NEGATIVE_TTL_MS) {
    // Recent miss — skip the heavy call entirely, don't re-load the RPC.
    return fallback;
  }
  // The timer handle MUST be cleared once call() settles: an uncancelled timer
  // fires 15s after EVERY call (including sub-second successes) and poisons the
  // miss cache, making DeFi positions vanish for ~45s out of every poll cycle.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call().then(
        (v) => { defiMissCache.delete(missKey); return v; },
        (err) => {
          console.warn(`[${protocol}] getPositions for ${walletAddress} failed:`, err);
          defiMissCache.set(missKey, Date.now());
          return fallback;
        },
      ),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[${protocol}] getPositions for ${walletAddress} timed out after ${DEFI_ADAPTER_TIMEOUT_MS}ms`);
          defiMissCache.set(missKey, Date.now());
          resolve(fallback);
        }, DEFI_ADAPTER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}


export async function getHoldings(
  userId: string,
  walletIds?: string[],
  priceOpts: FetchCurrentOptions = {},
  enrichOpts: GetHoldingsOptions = {},
): Promise<HoldingsResponse> {
  const db = getDb();

  if (walletIds && walletIds.length === 0) {
    // Explicit empty filter — return nothing.
    return {
      holdings: [],
      totals: { totalUsd: 0, holdingsCount: 0 },
      priceErrors: [],
      pricedAt: new Date().toISOString(),
      historicalMints: [],
    };
  }

  const filters = [eq(transfers.userId, userId), visibleMask];
  if (walletIds && walletIds.length > 0) {
    filters.push(inArray(transfers.walletId, walletIds));
  }

  // Wallet rows (id + address) for this request — fetched ONCE and reused by the
  // Helius-enrich, Kamino, Meteora, Jupiter, and stake blocks below. Each used to
  // re-run this identical query, i.e. 5 redundant round-trips per request. (DASH-003)
  const walletRows = await db
    .select({ id: wallets.id, address: wallets.address })
    .from(wallets)
    .where(
      walletIds && walletIds.length > 0
        ? and(eq(wallets.userId, userId), inArray(wallets.id, walletIds))
        : eq(wallets.userId, userId),
    );

  // Pick a representative symbol/decimals per mint (most recent occurrence).
  // No HAVING on this query — we need both currently-held and ever-held mints
  // in one pass; we split by sign in JS below.
  const rows = await db
    .select({
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      decimals: sql<number>`MAX(${transfers.decimals})`,
      balance: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      walletIds: sql<string[]>`array_agg(DISTINCT ${transfers.walletId}::text)`,
    })
    .from(transfers)
    .where(and(...filters))
    .groupBy(transfers.mint);

  const positiveRows = rows.filter((r) => Number(r.balance) > 0);
  const historicalMints = rows
    .filter((r) => Number(r.balance) <= 0)
    .map((r) => ({ mint: r.mint, symbol: r.symbol }));
  // Set of every mint that has *any* transfer history for this user. Used
  // to keep the source='ledger' classification when ledger-reconstruction
  // happens to land at ≤ 0 due to pagination caps / parser edge cases —
  // we don't want SOL or USDC tagged as 'discovered' just because we
  // couldn't fully replay their history. See don't-do про минусовые балансы.
  const mintsEverInLedger = new Set(rows.map((r) => r.mint));

  const mints = positiveRows.map((r) => r.mint);
  // Run all DefiLlama lookups + the 30d flow SQL in parallel — they don't
  // depend on each other and dominate getHoldings latency.
  const nowSec = Math.floor(Date.now() / 1000);
  const ts24hAgo = nowSec - 24 * 60 * 60;
  const [priceResult, priceTable24h, flow30d] = await Promise.all([
    fetchCurrent(mints, priceOpts),
    mints.length > 0
      ? prefetchPrices(
          mints.map((m) => ({ mint: m, timestamp: ts24hAgo })),
          // Default searchWidth ('12h') — same reasoning as in sync.ts.
          { ...(priceOpts.fetchImpl ? { fetchImpl: priceOpts.fetchImpl } : {}), ...(priceOpts.baseUrl ? { baseUrl: priceOpts.baseUrl } : {}) },
        )
      : Promise.resolve(null),
    fetchNetFlow30dByMint(db, userId, walletIds),
  ]);
  const { prices, missing } = priceResult;

  let totalUsd = 0;
  let holdings: Holding[] = positiveRows.map((r) => {
    const price = prices.get(r.mint) ?? null;
    const valueUsd = price !== null ? Number(r.balance) * price : null;
    if (valueUsd !== null) totalUsd += valueUsd;
    const price24h = priceTable24h?.get(r.mint, ts24hAgo) ?? null;
    const delta = price !== null && price24h !== null && price24h > 0
      ? ((price - price24h) / price24h) * 100
      : null;
    return {
      mint: r.mint,
      symbol: r.symbol,
      decimals: r.decimals,
      balance: r.balance,
      priceUsd: price,
      valueUsd,
      walletIds: r.walletIds,
      source: 'ledger' as const,
      logoUri: null,
      priceUsd24hAgo: price24h,
      delta24hPct: delta,
      netFlow30dUsd: flow30d.get(r.mint) ?? null,
    };
  });

  // Enrich with Helius /balances:
  //   1. Discover assets the user holds on-chain that aren't in transfers
  //      (airdrops, not-yet-synced inflows) — add as source: 'onchain'.
  //   2. Attach logoUri to ledger rows by matching on mint.
  //   3. ANCHOR ledger-row balances to on-chain truth. Reconstruction can
  //      drift when normalize.ts drops a leg or sync's pagination cap
  //      cuts history — without anchoring, the user sees phantom value
  //      (observed: 1032 JSOL in Portfolio on a wallet that holds 0 JSOL
  //      on-chain, ~$120k of phantom value). On-chain is ground truth.
  // Failures are silent — we keep ledger-only output.
  const enrich = enrichOpts.enrichWithHelius ?? !!process.env['HELIUS_API_KEY'];
  if (enrich && (!walletIds || walletIds.length > 0)) {
    const walletRowsForBalance = walletRows;

    const fetcher =
      enrichOpts.fetchHeliusBalances ?? makeDefaultHeliusBalancesFetcher();

    // Pass 1: aggregate Helius `/balances` per-mint across every selected
    // wallet. Helius may report zero-balance ATAs explicitly — those
    // become the override signal for ledger rows that drifted positive.
    const onchainAggByMint = new Map<
      string,
      { units: number; symbol: string | null; decimals: number; logoUri: string | null;
        priceUsd: number | null; walletIds: string[] }
    >();
    let heliusCoveredAnyWallet = false;
    // Fetch Helius /balances per wallet in parallel (each ~100ms+; sequential was
    // the main multi-wallet dashboard latency). Accumulate in the resolved wallet
    // order so walletIds ordering is preserved; per-wallet catch keeps the
    // skip-on-failure semantics. (DASH-004)
    const balPerWallet = await Promise.all(
      walletRowsForBalance.map(async (w) => {
        try { return { w, r: await fetcher(w.address) }; } catch { return { w, r: null }; }
      }),
    );
    for (const { w, r } of balPerWallet) {
      if (!r) continue;
      heliusCoveredAnyWallet = true;
      for (const it of r.balances) {
        const prev = onchainAggByMint.get(it.mint);
        onchainAggByMint.set(it.mint, {
          units: (prev?.units ?? 0) + (it.balance ?? 0),
          symbol: prev?.symbol ?? it.symbol,
          decimals: prev?.decimals ?? it.decimals,
          logoUri: prev?.logoUri ?? it.logoUri,
          priceUsd: it.pricePerToken ?? prev?.priceUsd ?? null,
          walletIds: [...(prev?.walletIds ?? []), w.id],
        });
      }
    }

    // Pass 1.5: Helius `/balances` fallback via Solana RPC ATA discovery.
    // Helius's Wallet API (`api.helius.xyz`) gets WAF-blocked on shared
    // Hetzner IPs while their RPC host (`mainnet.helius-rpc.com`) keeps
    // working. When EVERY Helius call came back null, walk all
    // wallet-owned ATAs via `getTokenAccountsByOwner` and populate
    // `onchainAggByMint` so Pass 2 (anchor) and Pass 4 (discovery) still
    // have an on-chain truth source. Symbol/logoUri stay null (RPC
    // doesn't carry them); price is filled below via fetchCurrent.
    if (!heliusCoveredAnyWallet && walletRowsForBalance.length > 0) {
      const richFetcher: (addr: string) => Promise<Map<string, { units: number; decimals: number }> | null> =
        enrichOpts.fetchOnchainAtasRich === null
          ? async () => null
          : enrichOpts.fetchOnchainAtasRich ??
            (async (addr) => {
              try { return await getWalletAtasRich(addr); }
              catch { return null; }
            });
      for (const w of walletRowsForBalance) {
        const m = await richFetcher(w.address).catch(() => null);
        if (m === null) continue;
        for (const [mint, entry] of m) {
          const prev = onchainAggByMint.get(mint);
          onchainAggByMint.set(mint, {
            units: (prev?.units ?? 0) + entry.units,
            symbol: prev?.symbol ?? null,
            decimals: prev?.decimals ?? entry.decimals,
            logoUri: prev?.logoUri ?? null,
            priceUsd: prev?.priceUsd ?? null,
            walletIds: [...(prev?.walletIds ?? []), w.id],
          });
        }
      }
    }

    // Pass 1.6: symbol-fill for RPC-discovered mints from the shared
    // `token_metadata` cache (populated by sync.prefetchSymbols). Helius
    // would have given us symbol+logo inline; the RPC fallback can't, so
    // we lean on what previous syncs already learned. logoUri stays null
    // because token_metadata doesn't cache it (DAS gives it but we don't
    // persist) — acceptable until Helius routes are restored.
    const aggMintsMissingSymbol = [...onchainAggByMint.entries()]
      .filter(([, agg]) => agg.symbol === null)
      .map(([m]) => m);
    if (aggMintsMissingSymbol.length > 0) {
      const meta = await db
        .select({ mint: tokenMetadata.mint, symbol: tokenMetadata.symbol, decimals: tokenMetadata.decimals })
        .from(tokenMetadata)
        .where(inArray(tokenMetadata.mint, aggMintsMissingSymbol));
      for (const row of meta) {
        const agg = onchainAggByMint.get(row.mint);
        if (!agg) continue;
        if (agg.symbol === null && row.symbol !== null) agg.symbol = row.symbol;
        // Trust token_metadata.decimals over RPC's reading when both
        // available — DAS surfaces canonical mint metadata, RPC reads
        // off a specific ATA which is the same value but goes through
        // an extra parsing layer.
        if (row.decimals !== null) agg.decimals = row.decimals;
      }
    }

    // Pass 1.7: price-fill for RPC-discovered mints. Helius `/balances`
    // bundles `pricePerToken`; the RPC fallback doesn't, so anything
    // currently without a price gets one from `fetchCurrent` (DefiLlama
    // current with stable-mint pinning). Cheap — same call as the main
    // pricing path, hits the in-memory 5-min cache.
    const aggMintsMissingPrice = [...onchainAggByMint.entries()]
      .filter(([, agg]) => agg.priceUsd === null)
      .map(([m]) => m);
    if (aggMintsMissingPrice.length > 0) {
      const extra = await fetchCurrent(aggMintsMissingPrice, priceOpts);
      for (const m of aggMintsMissingPrice) {
        const p = extra.prices.get(m);
        if (p === undefined) continue;
        const agg = onchainAggByMint.get(m);
        if (agg) agg.priceUsd = p;
      }
    }

    // Pass 2: anchor existing ledger Holdings to on-chain balance when
    // Helius covers that mint. logoUri/symbol attach the same way as
    // before. Adjust the running totalUsd by the value delta.
    for (const ledger of holdings) {
      const agg = onchainAggByMint.get(ledger.mint);
      if (!agg) continue;
      if (!ledger.logoUri && agg.logoUri) ledger.logoUri = agg.logoUri;
      if (!ledger.symbol && agg.symbol) ledger.symbol = agg.symbol;
      const oldValue = ledger.valueUsd ?? 0;
      ledger.balance = String(agg.units);
      ledger.valueUsd = ledger.priceUsd !== null ? agg.units * ledger.priceUsd : null;
      totalUsd += (ledger.valueUsd ?? 0) - oldValue;
    }

    // Pass 2.5: for ledger mints that Helius did NOT return (Helius
    // `/balances` omits zero-balance ATAs), fall back to Solana RPC
    // `getTokenAccountsByOwner` with includeZero=true via the
    // `fetchOnchainBalances` seam. RPC is authoritative: it returns
    // every ATA the wallet owns, balance and all. If we get a
    // successful response and the mint is absent (or 0), override the
    // ledger row to 0. On a failed/skipped RPC call, leave the ledger
    // value untouched — silent override on transient errors would
    // erase real positions.
    const heliusMintsCovered = new Set(onchainAggByMint.keys());
    const onchainAuthoritative = new Set(onchainAggByMint.keys());
    const ledgerMintsMissingHelius = new Set<string>();
    for (const h of holdings) {
      if (!heliusMintsCovered.has(h.mint)) ledgerMintsMissingHelius.add(h.mint);
    }
    if (ledgerMintsMissingHelius.size > 0) {
      const onchainFetcher: (
        addr: string,
      ) => Promise<Map<string, number> | null> =
        enrichOpts.fetchOnchainBalances === null
          ? async () => null
          : enrichOpts.fetchOnchainBalances ??
            (async (addr) => {
              try {
                return await getWalletBalances(addr, { includeZero: true });
              } catch {
                return null;
              }
            });
      const rpcByMint = new Map<string, number>();
      const walletsCoveredByRpc = new Set<string>();
      for (const w of walletRowsForBalance) {
        const balances = await onchainFetcher(w.address).catch(() => null);
        if (balances === null) continue;
        walletsCoveredByRpc.add(w.address);
        for (const [mint, units] of balances) {
          if (!ledgerMintsMissingHelius.has(mint)) continue;
          rpcByMint.set(mint, (rpcByMint.get(mint) ?? 0) + units);
        }
      }
      // Only override when EVERY wallet's RPC call succeeded — otherwise
      // we can't tell whether a missing mint means "0 on-chain" or
      // "we just didn't get an answer for one of the wallets". Partial
      // data would risk over-zeroing legit positions.
      const allWalletsCovered =
        walletsCoveredByRpc.size === walletRowsForBalance.length;
      if (allWalletsCovered) {
        for (const ledger of holdings) {
          if (!ledgerMintsMissingHelius.has(ledger.mint)) continue;
          const rpcUnits = rpcByMint.get(ledger.mint) ?? 0;
          const oldValue = ledger.valueUsd ?? 0;
          ledger.balance = String(rpcUnits);
          ledger.valueUsd =
            ledger.priceUsd !== null ? rpcUnits * ledger.priceUsd : null;
          totalUsd += (ledger.valueUsd ?? 0) - oldValue;
        }
        for (const m of ledgerMintsMissingHelius) onchainAuthoritative.add(m);
      }
    }

    // Pass 3: drop the ledger row entirely if anchored on-chain balance
    // is 0 — phantom positions shouldn't surface in Portfolio. Both the
    // Helius pass and the RPC fallback above contribute to
    // `onchainAuthoritative` (the set of mints we have ground truth for).
    holdings = holdings.filter(
      (h) => !onchainAuthoritative.has(h.mint) || Number(h.balance) > 0,
    );

    // Pass 4: trim onchainAggByMint to ONLY the mints that should appear
    // as discovered rows below. Drop:
    //   - mints already in `holdings` (pass 2 anchored those in place);
    //   - mints with non-positive on-chain units (no need to push a $0 row).
    const ledgerMints = new Set(holdings.map((h) => h.mint));
    for (const [m, agg] of [...onchainAggByMint.entries()]) {
      if (ledgerMints.has(m) || agg.units <= 0) onchainAggByMint.delete(m);
    }

    for (const [mint, agg] of onchainAggByMint) {
      const valueUsd = agg.priceUsd !== null ? agg.units * agg.priceUsd : null;
      if (valueUsd !== null) totalUsd += valueUsd;
      const price24h = priceTable24h?.get(mint, ts24hAgo) ?? null;
      const delta = agg.priceUsd !== null && price24h !== null && price24h > 0
        ? ((agg.priceUsd - price24h) / price24h) * 100
        : null;
      // 'discovered' only when the mint has zero transfer history for this
      // user. If we've ever seen it in transfers but ledger reconstruction
      // landed at ≤ 0 (SOL / USDC after pagination cap), it's still a
      // ledger asset — Helius is just giving us the truer current balance.
      const source: 'ledger' | 'onchain' = mintsEverInLedger.has(mint) ? 'ledger' : 'onchain';
      holdings.push({
        mint,
        symbol: agg.symbol,
        decimals: agg.decimals,
        balance: String(agg.units),
        priceUsd: agg.priceUsd,
        valueUsd,
        walletIds: agg.walletIds,
        source,
        logoUri: agg.logoUri,
        priceUsd24hAgo: price24h,
        delta24hPct: delta,
        netFlow30dUsd: flow30d.get(mint) ?? null,
      });
    }
  }

  // ── Shared DeFi enrichment helpers ───────────────────────────────────
  // `foldUnderlying` is reused by both Kamino and Meteora enrichment to
  // attribute a position's native-unit + USD slice to the right Holding row
  // (or to spawn a brand-new row when nothing else in the wallet holds that
  // mint). Hoisted here so both protocol blocks share the same map and the
  // running `totalUsd` accumulator.
  const holdingByMint = new Map(holdings.map((h) => [h.mint, h]));
  const shortAddr = (addr: string): string =>
    addr.length <= 10 ? addr : `${addr.slice(0, 4)}…${addr.slice(-4)}`;

  const foldUnderlying = (
    walletId: string,
    mint: string,
    nativeAmount: number,
    usd: number,
    protocol: 'kamino' | 'meteora' | 'jupiter',
    kind: KaminoPositionKind | MeteoraPositionKind | JupiterPositionKind,
    label: string,
  ): void => {
    const existing = holdingByMint.get(mint);
    if (existing) {
      existing.balance = String(Number(existing.balance) + nativeAmount);
      existing.valueUsd = (existing.valueUsd ?? 0) + usd;
      if (!existing.walletIds.includes(walletId)) existing.walletIds.push(walletId);
      if (!existing.defiSources) existing.defiSources = [];
      existing.defiSources.push({ protocol, kind, valueUsd: usd, walletId, nativeAmount, label });
      totalUsd += usd;
    } else {
      // Brand-new mint introduced by a DeFi position. Recover symbol /
      // logo / decimals best-effort: leave decimals=0 and let the
      // frontend display the native-unit amount as-is. Price is implicit
      // (usd / nativeAmount when amount > 0).
      const priceUsd = nativeAmount > 0 ? usd / nativeAmount : null;
      const newRow: Holding = {
        mint,
        symbol: null,
        decimals: 0,
        balance: String(nativeAmount),
        priceUsd,
        valueUsd: usd,
        walletIds: [walletId],
        source: 'onchain',
        logoUri: null,
        priceUsd24hAgo: null,
        delta24hPct: null,
        netFlow30dUsd: null,
        defiSources: [{ protocol, kind, valueUsd: usd, walletId, nativeAmount, label }],
      };
      holdings.push(newRow);
      holdingByMint.set(mint, newRow);
      totalUsd += usd;
    }
  };

  // ── Kamino enrichment ────────────────────────────────────────────────
  //
  // Folds the user's klend obligations, kvault shares, and CLMM strategy
  // positions into the existing Holdings:
  //   - kvault: underlying-mint folded into the matching Holding (or new
  //     row when nothing else holds that mint).
  //   - clmm: tokenA + tokenB legs each folded into their respective
  //     Holdings.
  //   - klend_supply: each deposit folded into its mint.
  //   - klend_borrow / klend_multiply / klend_long / klend_short: emitted
  //     as a single synthetic row per obligation (mint =
  //     `__kamino__:<obligationAddress>`) with `kaminoMeta` populated.
  //     Borrows show negative netAccountUsd here only when the obligation
  //     is unhealthy (deposits − borrows < 0); usually it's positive.
  const kaminoEnabled =
    enrichOpts.kaminoEnabled ?? (process.env['KAMINO_ENABLED'] !== 'false');
  if (kaminoEnabled && (!walletIds || walletIds.length > 0)) {
    const kClient = enrichOpts.kaminoClient ?? makeDefaultKaminoClient();
    if (kClient) {
      const walletRowsForKamino = walletRows;

      const perWallet = await Promise.all(
        walletRowsForKamino.map(async (w) => {
          const positions = await defiCallWithTimeout(
            'kamino', w.address,
            () => kClient.getPositions(w.address),
            [] as KaminoPosition[],
          );
          return { walletId: w.id, positions };
        }),
      );

      // kvault / farm_stake adapter pins stables to $1 itself but leaves
      // non-stable underlyings at valueUsd=0; fetch DefiLlama prices for
      // any underlying mint we don't already have in the wallet (e.g.
      // SOL/JLP held only in a Kamino vault, KMNO held only via the staking
      // farm). Without this top-up the fold below would miss USD.
      const missingPriceMints = new Set<string>();
      for (const { positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'kvault' && p.valueUsd === 0 && !prices.has(p.underlyingMint)) {
            missingPriceMints.add(p.underlyingMint);
          }
          if (p.kind === 'farm_stake' && p.valueUsd === 0 && !prices.has(p.stakedMint)) {
            missingPriceMints.add(p.stakedMint);
          }
        }
      }
      if (missingPriceMints.size > 0) {
        const extra = await fetchCurrent([...missingPriceMints], priceOpts);
        for (const [mint, price] of extra.prices.entries()) prices.set(mint, price);
      }

      for (const { walletId, positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'kvault') {
            // Adapter pins stable underlyings to $1; for the rest we top up
            // prices from DefiLlama above. Trust adapter usd when present.
            const native = Number(p.underlyingAmount);
            let usd = p.valueUsd;
            if (usd === 0) {
              const existing = holdingByMint.get(p.underlyingMint);
              const price = existing?.priceUsd ?? prices.get(p.underlyingMint) ?? null;
              usd = price !== null ? native * price : 0;
            }
            foldUnderlying(walletId, p.underlyingMint, native, usd, 'kamino', p.kind, `Vault ${shortAddr(p.vaultAddress)}`);
            continue;
          }
          if (p.kind === 'clmm') {
            const stratLabel = `${p.dex} ${shortAddr(p.strategy)}`;
            foldUnderlying(walletId, p.tokenA.mint, Number(p.tokenA.amount), p.tokenA.usd, 'kamino', p.kind, stratLabel);
            foldUnderlying(walletId, p.tokenB.mint, Number(p.tokenB.amount), p.tokenB.usd, 'kamino', p.kind, stratLabel);
            continue;
          }
          if (p.kind === 'klend_supply') {
            const lendLabel = p.marketName ?? `Market ${shortAddr(p.market)}`;
            for (const d of p.deposits) {
              foldUnderlying(walletId, d.mint, Number(d.amount), d.usd, 'kamino', p.kind, lendLabel);
            }
            continue;
          }
          if (p.kind === 'farm_stake') {
            // Standalone farm — staked balance + same-token rewards already
            // summed into stakedAmount. Fold into the staked mint Holding.
            const native = Number(p.stakedAmount);
            let usd = p.valueUsd;
            if (usd === 0) {
              const existing = holdingByMint.get(p.stakedMint);
              const price = existing?.priceUsd ?? prices.get(p.stakedMint) ?? null;
              usd = price !== null ? native * price : 0;
            }
            foldUnderlying(walletId, p.stakedMint, native, usd, 'kamino', p.kind, `Farm ${shortAddr(p.farmAddress)}`);
            continue;
          }
          // Mixed-debt obligation: emit as a synthetic row.
          const synthMint = `${KAMINO_SYNTHETIC_MINT_PREFIX}${p.obligationAddress}`;
          holdings.push({
            mint: synthMint,
            symbol: `Kamino ${p.tagLabel}`,
            decimals: 0,
            balance: '0',
            priceUsd: null,
            valueUsd: p.netAccountUsd,
            walletIds: [walletId],
            source: 'onchain',
            logoUri: null,
            priceUsd24hAgo: null,
            delta24hPct: null,
            netFlow30dUsd: null,
            defiSources: [{
              protocol: 'kamino',
              kind: p.kind,
              valueUsd: p.netAccountUsd,
              walletId,
              nativeAmount: 0,
              label: `${p.marketName ?? shortAddr(p.market)} · ${p.tagLabel}`,
            }],
            kaminoMeta: {
              obligationAddress: p.obligationAddress,
              market: p.market,
              marketName: p.marketName,
              kind: p.kind,
              tagLabel: p.tagLabel,
              ltv: p.ltv,
              liquidationLtv: p.liquidationLtv,
              deposits: p.deposits.map((d) => ({ mint: d.mint, amount: d.amount, usd: d.usd })),
              borrows: p.borrows.map((b) => ({ mint: b.mint, amount: b.amount, usd: b.usd })),
            },
          });
          totalUsd += p.netAccountUsd;
        }
      }
    }
  }

  // ── Meteora enrichment ───────────────────────────────────────────────
  //
  // Folds DLMM (concentrated liquidity), DAMM v2 (cp-amm), and m3m3
  // (stake-for-fee) positions into Holdings:
  //   - dlmm: tokenX + tokenY each folded into their respective mints.
  //   - damm_v2: tokenA + tokenB each folded into their respective mints.
  //   - m3m3_stake: stakedMint folded; pending rewards left unfolded
  //     (display-only) to mirror Kamino farm_stake behaviour.
  // No mixed-debt synthetic rows in v1 — all positions are net-long.
  const meteoraEnabled =
    enrichOpts.meteoraEnabled ?? (process.env['METEORA_ENABLED'] !== 'false');
  if (meteoraEnabled && (!walletIds || walletIds.length > 0)) {
    const mClient = enrichOpts.meteoraClient ?? makeDefaultMeteoraClient();
    if (mClient) {
      const walletRowsForMeteora = walletRows;

      const perWallet = await Promise.all(
        walletRowsForMeteora.map(async (w) => {
          const positions = await defiCallWithTimeout(
            'meteora', w.address,
            () => mClient.getPositions(w.address),
            [] as MeteoraPosition[],
          );
          return { walletId: w.id, positions };
        }),
      );

      // Adapter pins stable mints to $1 inside legs but leaves non-stable
      // underlyings at usd=0; fetch DefiLlama for any mint we don't already
      // have priced (e.g. SOL/BONK/M3M3 held only via a Meteora position).
      const missingPriceMints = new Set<string>();
      for (const { positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'dlmm') {
            if (p.tokenX.usd === 0 && Number(p.tokenX.amount) > 0 && !prices.has(p.tokenX.mint)) {
              missingPriceMints.add(p.tokenX.mint);
            }
            if (p.tokenY.usd === 0 && Number(p.tokenY.amount) > 0 && !prices.has(p.tokenY.mint)) {
              missingPriceMints.add(p.tokenY.mint);
            }
          } else if (p.kind === 'damm_v2') {
            if (p.tokenA.usd === 0 && Number(p.tokenA.amount) > 0 && !prices.has(p.tokenA.mint)) {
              missingPriceMints.add(p.tokenA.mint);
            }
            if (p.tokenB.usd === 0 && Number(p.tokenB.amount) > 0 && !prices.has(p.tokenB.mint)) {
              missingPriceMints.add(p.tokenB.mint);
            }
          } else if (p.kind === 'm3m3_stake') {
            if (p.valueUsd === 0 && Number(p.stakedAmount) > 0 && !prices.has(p.stakedMint)) {
              missingPriceMints.add(p.stakedMint);
            }
          }
        }
      }
      if (missingPriceMints.size > 0) {
        const extra = await fetchCurrent([...missingPriceMints], priceOpts);
        for (const [mint, price] of extra.prices.entries()) prices.set(mint, price);
      }

      // Top-up a leg's USD if the adapter left it at 0 (non-stable mint)
      // and we now have a DefiLlama price.
      const usdForLeg = (mint: string, native: number, adapterUsd: number): number => {
        if (adapterUsd > 0) return adapterUsd;
        const existing = holdingByMint.get(mint);
        const price = existing?.priceUsd ?? prices.get(mint) ?? null;
        return price !== null ? native * price : 0;
      };

      for (const { walletId, positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'dlmm') {
            const label = `DLMM ${shortAddr(p.lbPair)}`;
            const aX = Number(p.tokenX.amount);
            const aY = Number(p.tokenY.amount);
            if (aX > 0) {
              foldUnderlying(walletId, p.tokenX.mint, aX, usdForLeg(p.tokenX.mint, aX, p.tokenX.usd), 'meteora', p.kind, label);
            }
            if (aY > 0) {
              foldUnderlying(walletId, p.tokenY.mint, aY, usdForLeg(p.tokenY.mint, aY, p.tokenY.usd), 'meteora', p.kind, label);
            }
            continue;
          }
          if (p.kind === 'damm_v2') {
            const label = `DAMM v2 ${shortAddr(p.pool)}`;
            const aA = Number(p.tokenA.amount);
            const aB = Number(p.tokenB.amount);
            if (aA > 0) {
              foldUnderlying(walletId, p.tokenA.mint, aA, usdForLeg(p.tokenA.mint, aA, p.tokenA.usd), 'meteora', p.kind, label);
            }
            if (aB > 0) {
              foldUnderlying(walletId, p.tokenB.mint, aB, usdForLeg(p.tokenB.mint, aB, p.tokenB.usd), 'meteora', p.kind, label);
            }
            continue;
          }
          if (p.kind === 'm3m3_stake') {
            const native = Number(p.stakedAmount);
            if (native <= 0) continue;
            const usd = usdForLeg(p.stakedMint, native, p.valueUsd);
            foldUnderlying(walletId, p.stakedMint, native, usd, 'meteora', p.kind, `m3m3 ${shortAddr(p.vaultAddress)}`);
            continue;
          }
        }
      }
    }
  }

  // ── Jupiter enrichment ───────────────────────────────────────────────
  //
  // Folds the user's Jupiter positions:
  //   - limit_order / dca: input mint folded into the matching Holding
  //     (or new row when nothing else holds it). The escrowed input is
  //     "balance off-wallet" that Helius can't see.
  //   - perp_long / perp_short: emitted as a single synthetic row per
  //     position (mint = `__jupiter__:<positionAddress>`) carrying
  //     side / sizeUsd / collateralUsd / pnlUsd in `defiSources` so the
  //     UI can render the perp distinctly. valueUsd is signed (long > 0,
  //     short < 0) so totals net delta-hedged accounts cleanly.
  //     Collateral (JLP) is held by the user's wallet and already
  //     surfaced via Helius — we do not fold it again.
  const jupiterEnabled =
    enrichOpts.jupiterEnabled ?? (process.env['JUPITER_ENABLED'] !== 'false');
  if (jupiterEnabled && (!walletIds || walletIds.length > 0)) {
    const jClient = enrichOpts.jupiterClient ?? makeDefaultJupiterClient();
    if (jClient) {
      const walletRowsForJupiter = walletRows;

      const perWallet = await Promise.all(
        walletRowsForJupiter.map(async (w) => {
          const positions = await defiCallWithTimeout(
            'jupiter', w.address,
            () => jClient.getPositions(w.address),
            [] as JupiterPosition[],
          );
          return { walletId: w.id, positions };
        }),
      );

      // Adapter pins stable input mints to $1 inside limit_order / dca but
      // leaves non-stable inputs at usd=0; fetch DefiLlama prices for any
      // input mint we don't already have so the fold doesn't lose USD.
      const missingPriceMints = new Set<string>();
      for (const { positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'limit_order' || p.kind === 'dca') {
            if (p.valueUsd === 0 && Number(p.inputAmount) > 0 && !prices.has(p.inputMint)) {
              missingPriceMints.add(p.inputMint);
            }
          }
        }
      }
      if (missingPriceMints.size > 0) {
        const extra = await fetchCurrent([...missingPriceMints], priceOpts);
        for (const [mint, price] of extra.prices.entries()) prices.set(mint, price);
      }

      const usdForJupLeg = (mint: string, native: number, adapterUsd: number): number => {
        if (adapterUsd > 0) return adapterUsd;
        const existing = holdingByMint.get(mint);
        const price = existing?.priceUsd ?? prices.get(mint) ?? null;
        return price !== null ? native * price : 0;
      };

      for (const { walletId, positions } of perWallet) {
        for (const p of positions) {
          if (p.kind === 'limit_order') {
            const native = Number(p.inputAmount);
            if (native <= 0) continue;
            const usd = usdForJupLeg(p.inputMint, native, p.valueUsd);
            foldUnderlying(walletId, p.inputMint, native, usd, 'jupiter', p.kind, `Limit ${shortAddr(p.orderAddress)}`);
            continue;
          }
          if (p.kind === 'dca') {
            const native = Number(p.inputAmount);
            if (native <= 0) continue;
            const usd = usdForJupLeg(p.inputMint, native, p.valueUsd);
            foldUnderlying(walletId, p.inputMint, native, usd, 'jupiter', p.kind, `DCA ${shortAddr(p.dcaAddress)}`);
            continue;
          }
          // Perp — emit as a synthetic row. valueUsd is already signed
          // (long > 0, short < 0). Carry side / size / collateral /
          // pnl in the defiSources tuple so the UI can render distinctly.
          const synthMint = `${JUPITER_SYNTHETIC_MINT_PREFIX}${p.positionAddress}`;
          const symbolForSide = p.side === 'long' ? 'JUP-LONG' : 'JUP-SHORT';
          holdings.push({
            mint: synthMint,
            symbol: symbolForSide,
            decimals: 0,
            balance: '0',
            priceUsd: null,
            valueUsd: p.valueUsd,
            walletIds: [walletId],
            source: 'onchain',
            logoUri: null,
            priceUsd24hAgo: null,
            delta24hPct: null,
            netFlow30dUsd: null,
            defiSources: [{
              protocol: 'jupiter',
              kind: p.kind,
              valueUsd: p.valueUsd,
              walletId,
              nativeAmount: 0,
              label: `${p.side === 'long' ? 'Long' : 'Short'} ${shortAddr(p.sideMint)}`,
            }],
          });
          totalUsd += p.valueUsd;
        }
      }
    }
  }

  // ── Stake-account fold ───────────────────────────────────────────────
  //
  // Native Solana stake accounts (Stake Program-owned, withdrawer authority
  // = the user's wallet) hold SOL outside of the wallet's main lamports
  // balance. Without explicit folding they don't appear in Portfolio at
  // all — the user sees only liquid SOL while a chunk of their balance is
  // delegated to validators. Fold all stake-account `totalLamports`
  // (delegated + rent-exempt reserve) into the SOL holding row with a
  // `defiSources` entry tagged `protocol: 'stake'` so the UI can surface
  // the breakdown via the existing badge mechanism.
  //
  // States included: active / activating / deactivating / inactive /
  // undelegated. All represent user-owned SOL locked in a stake account.
  if (enrich && enrichOpts.fetchStakeAccounts !== null) {
    const stakeWalletRows = walletRows;
    const stakeFetcher =
      enrichOpts.fetchStakeAccounts ?? (async (addr: string) => {
        try { return await getStakeAccounts(addr); }
        catch { return []; }
      });
    let totalStakeLamports = 0n;
    const stakeByWallet = new Map<string, bigint>();
    // Fetch every wallet's stake in parallel (was sequential — additive
    // latency for multi-wallet users), each bounded by a timeout so one
    // stalled RPC can't hang the whole endpoint.
    const stakeResults = await Promise.all(
      stakeWalletRows.map((w) =>
        withTimeout(() => stakeFetcher(w.address), ONCHAIN_TIMEOUT_MS, [] as StakeAccount[], `stake ${w.address}`)
          .catch(() => [] as StakeAccount[])
          .then((stakes) => ({ walletId: w.id, stakes })),
      ),
    );
    for (const { walletId: wid, stakes } of stakeResults) {
      for (const s of stakes) {
        totalStakeLamports += s.totalLamports;
        stakeByWallet.set(wid, (stakeByWallet.get(wid) ?? 0n) + s.totalLamports);
      }
    }
    if (totalStakeLamports > 0n) {
      // Resolve a SOL unit price. Prefer the existing SOL row's priceUsd
      // (already anchored via Helius / fetchCurrent), fall back to the
      // `prices` map keyed by canonical wSOL (priceMint mapping).
      const solRowForPrice = holdingByMint.get(SOL_MINT_NORMALIZED);
      const solPrice = solRowForPrice?.priceUsd ?? prices.get(SOL_MINT_NORMALIZED) ?? null;

      for (const [walletId, lamports] of stakeByWallet) {
        const nativeSol = lamportsToSol(lamports);
        const usd = solPrice !== null ? nativeSol * solPrice : 0;
        const existing = holdingByMint.get(SOL_MINT_NORMALIZED);
        if (existing) {
          existing.balance = String(Number(existing.balance) + nativeSol);
          existing.valueUsd = (existing.valueUsd ?? 0) + usd;
          if (!existing.walletIds.includes(walletId)) existing.walletIds.push(walletId);
          if (!existing.defiSources) existing.defiSources = [];
          existing.defiSources.push({
            protocol: 'stake', kind: 'stake_account',
            valueUsd: usd, walletId, nativeAmount: nativeSol, label: 'Stake accounts',
          });
          totalUsd += usd;
        } else {
          // No SOL row at all (extremely rare — wallet with stake but no
          // liquid SOL or transfer history). Spawn one.
          const fresh: Holding = {
            mint: SOL_MINT_NORMALIZED, symbol: 'SOL', decimals: 9,
            balance: String(nativeSol),
            priceUsd: solPrice,
            valueUsd: solPrice !== null ? nativeSol * solPrice : null,
            walletIds: [walletId],
            source: 'onchain', logoUri: null,
            priceUsd24hAgo: null, delta24hPct: null, netFlow30dUsd: null,
            defiSources: [{
              protocol: 'stake', kind: 'stake_account',
              valueUsd: usd, walletId, nativeAmount: nativeSol, label: 'Stake accounts',
            }],
          };
          holdings.push(fresh);
          holdingByMint.set(SOL_MINT_NORMALIZED, fresh);
          totalUsd += usd;
        }
      }
    }
  }

  // ── Jupiter verified-tokens safety check ────────────────────────────
  //
  // Batch-lookup every real (non-synthetic) mint against Jupiter's
  // verified-tokens index. Frontend uses the `isJupiterVerified` flag
  // to render a ⚠ warning + a link to `verified.jup.ag/dashboard/<mint>`
  // so users can self-investigate dust airdrops and scam tokens. Native
  // SOL marker is mapped to canonical wSOL because Jupiter only indexes
  // the SPL form. Synthetic mints (Kamino / Jupiter obligation rows)
  // skip the lookup entirely.
  {
    const SYNTHETIC_PREFIXES = ['__kamino__:', '__jupiter__:'];
    const isSynthetic = (m: string): boolean => SYNTHETIC_PREFIXES.some((p) => m.startsWith(p));
    const lookupMints = new Set<string>();
    for (const h of holdings) {
      if (isSynthetic(h.mint)) continue;
      lookupMints.add(h.mint === SOL_MINT_NORMALIZED ? WSOL_MINT : h.mint);
    }
    // Env-gate so tests + opt-outs can skip the live API hit. Default on.
    const jupiterVerifiedEnabled =
      enrichOpts.fetchJupiterVerified === null
        ? false
        : process.env['JUPITER_VERIFIED_ENABLED'] !== 'false';
    if (lookupMints.size > 0 && jupiterVerifiedEnabled) {
      const fetcher = enrichOpts.fetchJupiterVerified ?? (async (mints: readonly string[]) => {
        const out = new Map<string, { isVerified: boolean } | null>();
        const live = await prefetchJupiterTokenInfo(mints);
        for (const [mint, info] of live) {
          out.set(mint, info ? { isVerified: info.isVerified } : null);
        }
        return out;
      });
      const jupiterByMint = await fetcher([...lookupMints]);
      for (const h of holdings) {
        if (isSynthetic(h.mint)) continue;
        const key = h.mint === SOL_MINT_NORMALIZED ? WSOL_MINT : h.mint;
        const info = jupiterByMint.get(key);
        h.isJupiterVerified = info === undefined ? null : info !== null && info.isVerified === true;
      }
    }
  }

  // Fold wSOL (`So…112`) into native SOL (`So…111`). Wrapped SOL is just
  // SOL with an SPL token-account wrapper around it — typically appears
  // as a discovered leftover after a swap that didn't unwrap the
  // remainder. Users think of it as the same asset. We merge the
  // balance/USD into the native SOL row (creating one if absent), union
  // walletIds, and drop the wSOL row.
  {
    const wsolIdx = holdings.findIndex((h) => h.mint === WSOL_MINT);
    if (wsolIdx >= 0) {
      const wsol = holdings[wsolIdx]!;
      const solIdx = holdings.findIndex((h) => h.mint === SOL_MINT_NORMALIZED);
      if (solIdx >= 0) {
        const sol = holdings[solIdx]!;
        sol.balance = String(Number(sol.balance) + Number(wsol.balance));
        if (sol.valueUsd === null || wsol.valueUsd === null) {
          sol.valueUsd = (sol.valueUsd ?? 0) + (wsol.valueUsd ?? 0);
        } else {
          sol.valueUsd = sol.valueUsd + wsol.valueUsd;
        }
        for (const wid of wsol.walletIds) {
          if (!sol.walletIds.includes(wid)) sol.walletIds.push(wid);
        }
      } else {
        // No SOL row yet — promote wSOL into one. Rewrite mint, symbol,
        // logo so it reads as SOL everywhere downstream.
        wsol.mint = SOL_MINT_NORMALIZED;
        if (!wsol.symbol || wsol.symbol === 'wSOL' || wsol.symbol === 'WSOL') {
          wsol.symbol = 'SOL';
        }
      }
      if (solIdx >= 0) holdings.splice(wsolIdx, 1);
    }
  }

  holdings.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));

  // Dedupe: a mint that ended up in current holdings (either ledger-positive
  // or Helius-discovered) should not also appear in historical. This catches
  // SOL, where the ledger reconstruction can be ≤ 0 (rent-overhead noise)
  // while Helius still reports a real on-chain balance.
  const heldMintSet = new Set(holdings.map((h) => h.mint));
  const filteredHistoricalMints = historicalMints.filter((h) => !heldMintSet.has(h.mint));

  return {
    holdings,
    totals: { totalUsd, holdingsCount: holdings.length },
    priceErrors: missing,
    pricedAt: new Date().toISOString(),
    historicalMints: filteredHistoricalMints,
  };
}

/**
 * Per-mint USD net flow over the last 30 days. Sums signed (in/out)
 * transfer legs that carry a priceUsd. Spam/blocked/rent-overhead are
 * filtered via visibleMask. Returns Map<mint, netUsd>.
 */
async function fetchNetFlow30dByMint(
  db: ReturnType<typeof getDb>,
  userId: string,
  walletIds?: string[],
): Promise<Map<string, number>> {
  const filters = [
    eq(transfers.userId, userId),
    visibleMask,
    hasEffectivePrice,
    sql`${transfers.blockTime} >= NOW() - INTERVAL '30 days'`,
  ];
  if (walletIds && walletIds.length > 0) {
    filters.push(inArray(transfers.walletId, walletIds));
  }
  const rows = await db
    .select({
      mint: transfers.mint,
      netUsd: sql<string>`SUM(${transfers.amount} * ${effectivePrice} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
    })
    .from(transfers)
    .where(and(...filters))
    .groupBy(transfers.mint);
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.mint, Number(r.netUsd));
  return out;
}

// ─── Time series ────────────────────────────────────────────────────────────

export type DashboardRange = '30D' | '3M' | '9M' | '1Y' | 'ALL';
export type DashboardMetric = 'holdings' | 'netflow';
export type DashboardGranularity = 'day' | 'week' | 'month';

export interface TimeseriesPoint {
  t: string;
  units: string;
  usd: number | null;
  /** Solana mainnet epoch range covered by transfers in this bucket.
   *  null when the bucket has no transfers with a `slot` field in their
   *  rawData (e.g. manual entries, or older syncs predating slot capture). */
  epochs: { from: number; to: number } | null;
}

export interface TimeseriesSeries {
  mint: string;
  symbol: string | null;
  points: TimeseriesPoint[];
}

export interface TimeseriesResponse {
  metric: DashboardMetric;
  granularity: DashboardGranularity;
  range: { from: string; to: string };
  series: TimeseriesSeries[];
  totals: { startUsd: number; endUsd: number; deltaUsd: number; deltaPct: number };
}

export interface GetTimeseriesParams {
  metric: DashboardMetric;
  range: DashboardRange;
  walletIds?: string[];
  mints?: string[];
  /** Optional user override for bucket granularity. When omitted, derived
   *  from `range` (with adaptive override for ALL based on actual data span). */
  granularity?: DashboardGranularity;
  /** Optional explicit window. When provided, override the `range`-derived
   *  start (dateFrom) and now (dateTo). */
  dateFrom?: Date;
  dateTo?: Date;
  /** Test seam — defaults to `new Date()`. */
  now?: Date;
  /** Test seam — when provided, used instead of the module-default RPC fetcher. */
  balanceOpts?: OnchainBalancesOptions;
}

export function granularityFor(range: DashboardRange): DashboardGranularity {
  switch (range) {
    case '30D': return 'day';
    case '3M':  return 'day';
    case '9M':  return 'week';
    case '1Y':  return 'week';
    case 'ALL': return 'month';
  }
}

function rangeStart(range: DashboardRange, now: Date): Date | null {
  if (range === 'ALL') return null;
  const out = new Date(now);
  switch (range) {
    case '30D': out.setUTCDate(out.getUTCDate() - 30); break;
    case '3M':  out.setUTCMonth(out.getUTCMonth() - 3); break;
    case '9M':  out.setUTCMonth(out.getUTCMonth() - 9); break;
    case '1Y':  out.setUTCFullYear(out.getUTCFullYear() - 1); break;
  }
  return out;
}

export async function getTimeseries(
  userId: string,
  params: GetTimeseriesParams,
): Promise<TimeseriesResponse> {
  const db = getDb();
  const now = params.dateTo ?? params.now ?? new Date();
  const start = params.dateFrom ?? rangeStart(params.range, now);

  const baseFilters = [eq(transfers.userId, userId), visibleMask];
  if (params.walletIds && params.walletIds.length > 0) {
    baseFilters.push(inArray(transfers.walletId, params.walletIds));
  }
  if (params.mints && params.mints.length > 0) {
    baseFilters.push(inArray(transfers.mint, params.mints));
  }

  // Granularity precedence:
  //   1. explicit params.granularity wins.
  //   2. else, custom date window: derive from actual span.
  //   3. else, range='ALL': probe MIN(block_time) and adapt.
  //   4. else, fall back to the static range rule.
  let granularity: DashboardGranularity;
  if (params.granularity) {
    granularity = params.granularity;
  } else if (params.dateFrom && params.dateTo) {
    const days = Math.ceil(
      (params.dateTo.getTime() - params.dateFrom.getTime()) / (1000 * 60 * 60 * 24),
    );
    granularity = days <= 90 ? 'day' : days <= 365 ? 'week' : 'month';
  } else {
    granularity = granularityFor(params.range);
  }
  if (params.granularity === undefined && params.dateFrom === undefined && params.range === 'ALL') {
    const earliestRow = await db
      .select({ first: sql<Date | null>`MIN(${transfers.blockTime})` })
      .from(transfers)
      .where(and(...baseFilters));
    const earliest = earliestRow[0]?.first ?? null;
    if (earliest) {
      const days = Math.ceil(
        (now.getTime() - new Date(earliest).getTime()) / (1000 * 60 * 60 * 24),
      );
      granularity = days <= 90 ? 'day' : days <= 365 ? 'week' : 'month';
    } else {
      granularity = 'day';
    }
  }

  // Defense-in-depth: `granularity` is TypeScript-typed to the enum, but it
  // feeds sql.raw (string interpolation, not a bound param), so a future
  // refactor or cast bypassing the type would inject straight into SQL. Guard
  // with an explicit runtime allowlist before the raw interpolation.
  const ALLOWED_GRANULARITY = ['day', 'week', 'month'] as const;
  if (!(ALLOWED_GRANULARITY as readonly string[]).includes(granularity)) {
    throw new Error(`Invalid granularity: ${granularity}`);
  }
  const truncSql = sql.raw(`'${granularity}'`);

  // Bucketed flows in range.
  const inRangeFilters = [...baseFilters];
  if (start) inRangeFilters.push(sql`${transfers.blockTime} >= ${start}`);
  inRangeFilters.push(sql`${transfers.blockTime} <= ${now}`);

  const flowRows = await db
    .select({
      bucket: sql<Date>`date_trunc(${truncSql}, ${transfers.blockTime})`,
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      delta: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      // Stable mints are pinned to 1.00 even when DB priceUsd is NULL —
      // see effectivePrice. Both lastPrice and flowUsd use the override.
      lastPrice: sql<string | null>`(array_agg(${effectivePrice} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${effectivePrice} IS NOT NULL))[1]`,
      flowUsd: sql<string | null>`SUM(${transfers.amount} * ${effectivePrice} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      // Slot range covered by transfers in this bucket. Read from the dedicated
      // `slot` column (lifted out of raw_data in 0023) to avoid detoasting the
      // JSONB blob per query; COALESCE to the JSONB for any un-backfilled row.
      // NULL for manual entries / rows with no slot field.
      minSlot: sql<string | null>`MIN(COALESCE(${transfers.slot}, (${transfers.rawData}->>'slot')::numeric))`,
      maxSlot: sql<string | null>`MAX(COALESCE(${transfers.slot}, (${transfers.rawData}->>'slot')::numeric))`,
    })
    .from(transfers)
    .where(and(...inRangeFilters))
    .groupBy(sql`1`, transfers.mint)
    .orderBy(sql`1`);

  // Opening balances per mint — only used by the holdings metric.
  //
  // Strategy: anchor on the *current* on-chain balance (Solana RPC via
  // Helius) rather than integrating over our DB from −∞. If we know B_now
  // and the sum of in-range deltas D_in, then trueOpening = B_now − D_in.
  // This makes the last chart point always match on-chain reality,
  // regardless of how much pre-history we synced or any normalisation
  // gaps. Negative reconstructed balances (the symptom users were seeing)
  // disappear because we no longer assume "0 before our oldest tx".
  //
  // Fallback (RPC failure / mint not held now): integrate over transfers
  // before range_start, the prior behaviour.
  const openingByMint = new Map<string, number>();
  if (params.metric === 'holdings') {
    const dInByMint = new Map<string, number>();
    for (const r of flowRows) {
      dInByMint.set(r.mint, (dInByMint.get(r.mint) ?? 0) + Number(r.delta));
    }

    const walletRowsForBalance = await db
      .select({ address: wallets.address })
      .from(wallets)
      .where(
        params.walletIds && params.walletIds.length > 0
          ? and(eq(wallets.userId, userId), inArray(wallets.id, params.walletIds))
          : eq(wallets.userId, userId),
      );

    const onchainByMint = new Map<string, number>();
    // Parallel per-wallet balance fetch for the opening anchor (DASH-004).
    const openingBalPerWallet = await Promise.all(
      walletRowsForBalance.map(async (w) => {
        try { return await getWalletBalances(w.address, params.balanceOpts ?? {}); }
        catch { return null; }
      }),
    );
    for (const balances of openingBalPerWallet) {
      if (balances === null) continue;
      for (const [mint, units] of balances) {
        onchainByMint.set(mint, (onchainByMint.get(mint) ?? 0) + units);
      }
    }

    for (const [mint, dIn] of dInByMint) {
      const bNow = onchainByMint.get(mint);
      if (bNow !== undefined) openingByMint.set(mint, bNow - dIn);
    }

    if (start) {
      const haveOnchain = new Set(openingByMint.keys());
      const missingMints = [...dInByMint.keys()].filter((m) => !haveOnchain.has(m));
      if (missingMints.length > 0) {
        const openingFilters = [
          ...baseFilters,
          sql`${transfers.blockTime} < ${start}`,
          inArray(transfers.mint, missingMints),
        ];
        const openingRows = await db
          .select({
            mint: transfers.mint,
            balance: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
          })
          .from(transfers)
          .where(and(...openingFilters))
          .groupBy(transfers.mint);
        for (const r of openingRows) openingByMint.set(r.mint, Number(r.balance));
      }
    }
  }

  // Group flows by mint, build cumulative units + USD with carry-forward price.
  const seriesByMint = new Map<string, { symbol: string | null; rows: typeof flowRows }>();
  for (const r of flowRows) {
    const entry = seriesByMint.get(r.mint) ?? { symbol: r.symbol, rows: [] as typeof flowRows };
    entry.symbol ??= r.symbol;
    entry.rows.push(r);
    seriesByMint.set(r.mint, entry);
  }

  const epochsForRow = (r: { minSlot: string | null; maxSlot: string | null }) => {
    if (r.minSlot === null || r.maxSlot === null) return null;
    const minSlot = Number(r.minSlot);
    const maxSlot = Number(r.maxSlot);
    if (!Number.isFinite(minSlot) || !Number.isFinite(maxSlot)) return null;
    return { from: epochForSlot(minSlot), to: epochForSlot(maxSlot) };
  };

  const series: TimeseriesSeries[] = [];
  for (const [mint, entry] of seriesByMint) {
    if (params.metric === 'holdings') {
      let running = openingByMint.get(mint) ?? 0;
      let lastPrice: number | null = null;
      const points: TimeseriesPoint[] = [];
      for (const r of entry.rows) {
        running += Number(r.delta);
        if (r.lastPrice !== null) lastPrice = Number(r.lastPrice);
        // Holdings ≥ 0 is an invariant: an asset is either present or absent.
        // Reconstruction can dip below zero when DB transfers are incomplete
        // (early inflows fell off the sync window, parser edge cases). Clamp
        // each emitted point — the right edge still anchors on B_now (which
        // is itself ≥ 0), so the line ends correctly while missing-data
        // troughs read as a flat zero rather than a misleading negative.
        const displayed = running < 0 ? 0 : running;
        const usd = lastPrice !== null ? displayed * lastPrice : null;
        points.push({
          t: new Date(r.bucket).toISOString(),
          units: String(displayed),
          usd,
          epochs: epochsForRow(r),
        });
      }
      series.push({ mint, symbol: entry.symbol, points });
    } else {
      const points: TimeseriesPoint[] = entry.rows.map((r) => ({
        t: new Date(r.bucket).toISOString(),
        units: r.delta,
        usd: r.flowUsd === null ? null : Number(r.flowUsd),
        epochs: epochsForRow(r),
      }));
      series.push({ mint, symbol: entry.symbol, points });
    }
  }

  // Compute totals across all series at first/last shared moments.
  const sumUsd = (atIndex: 'first' | 'last') => {
    let total = 0;
    for (const s of series) {
      const p = atIndex === 'first' ? s.points[0] : s.points.at(-1);
      if (p?.usd != null) total += p.usd;
    }
    return total;
  };
  const startUsd = sumUsd('first');
  const endUsd = sumUsd('last');
  const deltaUsd = endUsd - startUsd;
  const deltaPct = startUsd === 0 ? 0 : (deltaUsd / startUsd) * 100;

  // Determine response range.
  const fromIso = start ? start.toISOString()
    : (flowRows[0]?.bucket ? new Date(flowRows[0].bucket).toISOString() : now.toISOString());

  return {
    metric: params.metric,
    granularity,
    range: { from: fromIso, to: now.toISOString() },
    series,
    totals: { startUsd, endUsd, deltaUsd, deltaPct },
  };
}

// ─── Stake accounts ─────────────────────────────────────────────────────────

export interface StakeAccountSummary {
  pubkey: string;
  walletId: string;
  walletAddress: string;
  voter: string | null;
  stakeSol: number;
  totalSol: number;
  activationEpoch: number | null;
  deactivationEpoch: number | null;
  state: StakeAccount['state'];
}

export interface StakeResponse {
  accounts: StakeAccountSummary[];
  totals: {
    activeSol: number;
    activatingSol: number;
    deactivatingSol: number;
    inactiveSol: number;
    undelegatedSol: number;
  };
  /** Validators distinct count, sorted by share. */
  byValidator: { voter: string; stakeSol: number }[];
}

export interface GetStakeOptions {
  /** Test seam — replaces the RPC fetcher. */
  fetchOpts?: FetchStakeOptions;
}

const LAMPORTS_PER_SOL = 1_000_000_000n;
function lamportsToSol(l: bigint): number {
  // Convert via integer arithmetic to keep precision for typical wallet sizes.
  const whole = Number(l / LAMPORTS_PER_SOL);
  const frac = Number(l % LAMPORTS_PER_SOL) / 1e9;
  return whole + frac;
}

export async function getStake(
  userId: string,
  walletIds?: string[],
  opts: GetStakeOptions = {},
): Promise<StakeResponse> {
  const db = getDb();

  const walletRows = await db
    .select({ id: wallets.id, address: wallets.address })
    .from(wallets)
    .where(
      walletIds && walletIds.length > 0
        ? and(eq(wallets.userId, userId), inArray(wallets.id, walletIds))
        : eq(wallets.userId, userId),
    );

  const accounts: StakeAccountSummary[] = [];
  // Fetch per wallet in parallel (each is an independent RPC scan); accumulate in
  // the resolved order. Per-wallet catch preserves the "skip a failed wallet"
  // semantics of the old sequential loop. (DASH-004)
  const stakesPerWallet = await Promise.all(
    walletRows.map(async (w) => {
      try {
        return { w, stakes: await getStakeAccounts(w.address, opts.fetchOpts ?? {}) };
      } catch {
        return { w, stakes: [] as Awaited<ReturnType<typeof getStakeAccounts>> };
      }
    }),
  );
  for (const { w, stakes } of stakesPerWallet) {
    for (const s of stakes) {
      accounts.push({
        pubkey: s.pubkey,
        walletId: w.id,
        walletAddress: w.address,
        voter: s.voter,
        stakeSol: lamportsToSol(s.stakeLamports),
        totalSol: lamportsToSol(s.totalLamports),
        activationEpoch: s.activationEpoch !== null ? Number(s.activationEpoch) : null,
        deactivationEpoch:
          s.deactivationEpoch !== null && s.deactivationEpoch !== 0xffffffffffffffffn
            ? Number(s.deactivationEpoch)
            : null,
        state: s.state,
      });
    }
  }

  let activeSol = 0, activatingSol = 0, deactivatingSol = 0, inactiveSol = 0, undelegatedSol = 0;
  const byVoter = new Map<string, number>();
  for (const a of accounts) {
    if (a.state === 'active' || a.state === 'activating' || a.state === 'deactivating') {
      if (a.voter) byVoter.set(a.voter, (byVoter.get(a.voter) ?? 0) + a.stakeSol);
    }
    switch (a.state) {
      case 'active': activeSol += a.stakeSol; break;
      case 'activating': activatingSol += a.stakeSol; break;
      case 'deactivating': deactivatingSol += a.stakeSol; break;
      case 'inactive': inactiveSol += a.stakeSol; break;
      case 'undelegated': undelegatedSol += a.totalSol; break;
    }
  }

  const byValidator = [...byVoter.entries()]
    .map(([voter, stakeSol]) => ({ voter, stakeSol }))
    .sort((a, b) => b.stakeSol - a.stakeSol);

  return {
    accounts,
    totals: { activeSol, activatingSol, deactivatingSol, inactiveSol, undelegatedSol },
    byValidator,
  };
}

// ─── DeFi positions (raw, not folded into Holdings) ────────────────────────
//
// Holdings folds DeFi positions into per-mint rows for the asset view.
// This endpoint returns positions in their native shape so the UI can render
// each protocol's primitives distinctly (Kamino's lend/vault/clmm/farm,
// Meteora's DLMM/DAMM v2/m3m3). New protocols append to the same flat list
// — frontend dispatches on `position.protocol`.

export type DefiPosition = KaminoPosition | MeteoraPosition | JupiterPosition;

export interface DefiPositionRow {
  walletId: string;
  position: DefiPosition;
}

export interface DefiResponse {
  positions: DefiPositionRow[];
  totals: { totalUsd: number; positionsCount: number };
  fetchedAt: string;
}

export interface GetDefiOptions {
  /** Test seam — replaces the live Kamino client. */
  kaminoClient?: KaminoClient;
  /** Defaults to env KAMINO_ENABLED; unset env = enabled. */
  kaminoEnabled?: boolean;
  /** Test seam — replaces the live Meteora client. */
  meteoraClient?: MeteoraClient;
  /** Defaults to env METEORA_ENABLED; unset env = enabled. */
  meteoraEnabled?: boolean;
  /** Test seam — replaces the live Jupiter client. */
  jupiterClient?: JupiterClient;
  /** Defaults to env JUPITER_ENABLED; unset env = enabled. */
  jupiterEnabled?: boolean;
}

export async function getDefiPositions(
  userId: string,
  walletIds?: string[],
  opts: GetDefiOptions = {},
): Promise<DefiResponse> {
  const empty = (): DefiResponse => ({
    positions: [],
    totals: { totalUsd: 0, positionsCount: 0 },
    fetchedAt: new Date().toISOString(),
  });
  if (walletIds && walletIds.length === 0) return empty();

  const kaminoEnabled = opts.kaminoEnabled ?? (process.env['KAMINO_ENABLED'] !== 'false');
  const meteoraEnabled = opts.meteoraEnabled ?? (process.env['METEORA_ENABLED'] !== 'false');
  const jupiterEnabled = opts.jupiterEnabled ?? (process.env['JUPITER_ENABLED'] !== 'false');
  const kClient = kaminoEnabled ? (opts.kaminoClient ?? makeDefaultKaminoClient()) : null;
  const mClient = meteoraEnabled ? (opts.meteoraClient ?? makeDefaultMeteoraClient()) : null;
  const jClient = jupiterEnabled ? (opts.jupiterClient ?? makeDefaultJupiterClient()) : null;
  if (!kClient && !mClient && !jClient) return empty();

  const db = getDb();
  const walletRows = await db
    .select({ id: wallets.id, address: wallets.address })
    .from(wallets)
    .where(
      walletIds && walletIds.length > 0
        ? and(eq(wallets.userId, userId), inArray(wallets.id, walletIds))
        : eq(wallets.userId, userId),
    );

  // Each wallet × protocol pair is fetched in parallel. A protocol failing
  // for one wallet doesn't drop the other protocol's positions. Same timeout +
  // negative-cache guard as the holdings path — without it this endpoint could
  // hang for the full SDK/RPC duration (the previous bare .catch had no ceiling).
  const perWallet = await Promise.all(
    walletRows.map(async (w) => {
      const [kPositions, mPositions, jPositions] = await Promise.all([
        kClient
          ? defiCallWithTimeout('kamino', w.address, () => kClient.getPositions(w.address), [] as KaminoPosition[])
          : Promise.resolve([] as KaminoPosition[]),
        mClient
          ? defiCallWithTimeout('meteora', w.address, () => mClient.getPositions(w.address), [] as MeteoraPosition[])
          : Promise.resolve([] as MeteoraPosition[]),
        jClient
          ? defiCallWithTimeout('jupiter', w.address, () => jClient.getPositions(w.address), [] as JupiterPosition[])
          : Promise.resolve([] as JupiterPosition[]),
      ]);
      return { walletId: w.id, positions: [...kPositions, ...mPositions, ...jPositions] as DefiPosition[] };
    }),
  );

  const flat: DefiPositionRow[] = [];
  let totalUsd = 0;
  for (const { walletId, positions } of perWallet) {
    for (const p of positions) {
      flat.push({ walletId, position: p });
      totalUsd += p.valueUsd;
    }
  }
  flat.sort((a, b) => b.position.valueUsd - a.position.valueUsd);

  return {
    positions: flat,
    totals: { totalUsd, positionsCount: flat.length },
    fetchedAt: new Date().toISOString(),
  };
}

// ─── Counterparty leaderboard ──────────────────────────────────────────────

export interface CounterpartyRow {
  address: string;
  label: string | null;
  labelKind: 'contact' | 'known' | 'identity' | null;
  domain: string | null;
  inflowUsd: number;
  outflowUsd: number;
  netUsd: number;
  txCount: number;
  legCount: number;
  lastSeen: string;
}

export interface CounterpartiesResponse {
  /** External entities — TRANSFER / NFT / etc. legs. */
  counterparties: CounterpartyRow[];
  /** Router / aggregator / flash-loan PDAs (legs of SWAP / FLASH_*) — surfaced
   *  separately so they don't drown out the main leaderboard. Same row shape. */
  routers: CounterpartyRow[];
  /** Sum across the `counterparties` list only (not routers). */
  totals: { inflowUsd: number; outflowUsd: number };
}

export interface GetCounterpartiesParams {
  walletIds?: string[];
  dateFrom?: Date;
  dateTo?: Date;
  limit?: number;
}

export interface GetCounterpartiesOptions {
  identityOpts?: ResolveOptions;
}

export async function getCounterparties(
  userId: string,
  params: GetCounterpartiesParams = {},
  opts: GetCounterpartiesOptions = {},
): Promise<CounterpartiesResponse> {
  const db = getDb();
  const limit = Math.min(params.limit ?? 25, 100);

  // Common filters: visibility mask, optional wallet/date scope, must have
  // a USD price (legs without one would inflate counts at zero volume).
  const baseFilters: SQL[] = [
    eq(transfers.userId, userId),
    visibleMask as SQL,
    // Stable mints are always 1.00 even when DB priceUsd is NULL (see
    // effectivePrice). Don't drop them at the filter step.
    hasEffectivePrice as SQL,
  ];
  if (params.walletIds && params.walletIds.length > 0) {
    baseFilters.push(inArray(transfers.walletId, params.walletIds));
  }
  if (params.dateFrom) baseFilters.push(sql`${transfers.blockTime} >= ${params.dateFrom}`);
  if (params.dateTo) baseFilters.push(sql`${transfers.blockTime} <= ${params.dateTo}`);

  // Exclude the user's own wallets — internal moves are not external flow.
  const ownAddresses = await db
    .select({ address: wallets.address })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  const ownSet = new Set(ownAddresses.map((w) => w.address));

  // Two parallel aggregations: only allowlisted p2p tx types are
  // provisionally external; everything else is router-y. Fetch with extra
  // headroom — post-pass label routing + pin-to-routers can drop rows from
  // the external slice, so we want enough candidates to keep the top-N
  // stable after the move.
  const fetchLimit = limit * 2;
  const [provisionalExternal, txTypeRouters] = await Promise.all([
    aggregateCounterparties(
      [...baseFilters, inArray(transfers.type, EXTERNAL_TX_TYPES)],
      ownSet,
      fetchLimit,
    ),
    aggregateCounterparties(
      [...baseFilters, notInArray(transfers.type, EXTERNAL_TX_TYPES)],
      ownSet,
      fetchLimit,
    ),
  ]);

  // Resolve labels in a single pass for both lists — share the Helius/known
  // batch so we never roundtrip the same address twice.
  const allAddrs = Array.from(new Set([
    ...provisionalExternal.map((r) => r.address),
    ...txTypeRouters.map((r) => r.address),
  ]));
  const labelMap = await resolveLabelsForAddresses(userId, allAddrs, opts.identityOpts);

  // Bucket routers (tx-type-driven) into a map for cheap merge with any
  // address-level reroutes from the external list.
  const routerByAddr = new Map<string, RawCounterpartyRow>();
  for (const r of txTypeRouters) routerByAddr.set(r.address, r);

  // Pin-to-routers rule: if an address has ANY router-type leg OR carries
  // a protocol/system label, ALL of its provisional-external legs go to
  // the routers list too. Otherwise an address with mixed activity (e.g.
  // FLASH_LOAN_END + UNKNOWN, or WITHDRAW + TRANSFER for a yield-bot
  // wallet) would split awkwardly across both cards. Contact labels are
  // preserved as the displayed name but no longer pin-to-main.
  const finalExternal: RawCounterpartyRow[] = [];
  for (const r of provisionalExternal) {
    const pinToRouters = routerByAddr.has(r.address) || isRouterByLabel(labelMap.get(r.address));
    if (pinToRouters) {
      const existing = routerByAddr.get(r.address);
      routerByAddr.set(r.address, existing ? mergeRawRows(existing, r) : r);
    } else {
      finalExternal.push(r);
    }
  }

  // Sort each list independently by gross volume and slice to the user's
  // limit. External rows are already gross-sorted from SQL; routers may
  // have changed after the merge so sort them again.
  const counterparties = finalExternal
    .slice(0, limit)
    .map((r) => attachLabel(r, labelMap));
  const routers = [...routerByAddr.values()]
    .sort((a, b) => (b.inflowUsd + b.outflowUsd) - (a.inflowUsd + a.outflowUsd))
    .slice(0, limit)
    .map((r) => attachLabel(r, labelMap));

  let totalInflow = 0, totalOutflow = 0;
  for (const c of counterparties) {
    totalInflow += c.inflowUsd;
    totalOutflow += c.outflowUsd;
  }

  return {
    counterparties,
    routers,
    totals: { inflowUsd: totalInflow, outflowUsd: totalOutflow },
  };
}

function mergeRawRows(a: RawCounterpartyRow, b: RawCounterpartyRow): RawCounterpartyRow {
  return {
    address: a.address,
    inflowUsd: a.inflowUsd + b.inflowUsd,
    outflowUsd: a.outflowUsd + b.outflowUsd,
    txCount: a.txCount + b.txCount,
    legCount: a.legCount + b.legCount,
    lastSeen: a.lastSeen > b.lastSeen ? a.lastSeen : b.lastSeen,
  };
}

interface RawCounterpartyRow {
  address: string;
  inflowUsd: number;
  outflowUsd: number;
  txCount: number;
  legCount: number;
  lastSeen: Date;
}

async function aggregateCounterparties(
  filters: SQL[],
  ownSet: Set<string>,
  limit: number,
): Promise<RawCounterpartyRow[]> {
  const db = getDb();
  const cpAddrSql = sql`CASE ${transfers.direction} WHEN 'in' THEN ${transfers.fromAddress} ELSE ${transfers.toAddress} END`;
  const rows = await db
    .select({
      address: sql<string>`${cpAddrSql}`,
      inflowUsd:
        sql<string>`SUM(CASE ${transfers.direction} WHEN 'in'  THEN ${transfers.amount} * ${effectivePrice} ELSE 0 END)::text`,
      outflowUsd:
        sql<string>`SUM(CASE ${transfers.direction} WHEN 'out' THEN ${transfers.amount} * ${effectivePrice} ELSE 0 END)::text`,
      txCount: sql<number>`COUNT(DISTINCT ${transfers.signature})::int`,
      legCount: sql<number>`COUNT(*)::int`,
      lastSeen: sql<Date>`MAX(${transfers.blockTime})`,
    })
    .from(transfers)
    .where(and(...filters))
    .groupBy(sql`1`)
    .orderBy(
      sql`SUM(${transfers.amount} * ${effectivePrice}) DESC`,
    )
    .limit(limit + ownSet.size);

  return rows
    .filter((r) => !ownSet.has(r.address))
    .slice(0, limit)
    .map((r) => ({
      address: r.address,
      inflowUsd: Number(r.inflowUsd ?? 0),
      outflowUsd: Number(r.outflowUsd ?? 0),
      txCount: r.txCount,
      legCount: r.legCount,
      lastSeen: r.lastSeen,
    }));
}

interface ResolvedLabel {
  label: string | null;
  labelKind: CounterpartyRow['labelKind'];
  domain: string | null;
  /** Seed category from `known_addresses` when labelKind === 'known'. Used
   *  to route DEX/staking/lending/etc. PDAs to the routers list even when
   *  they appear in plain TRANSFER legs. */
  knownCategory: string | null;
  /** Helius identity classification: 'exchange' / 'protocol' / 'unknown'.
   *  Drives the same routing decision when no curated seed entry exists. */
  identityType: string | null;
}

async function resolveLabelsForAddresses(
  userId: string,
  addrs: string[],
  identityOpts?: ResolveOptions,
): Promise<Map<string, ResolvedLabel>> {
  if (addrs.length === 0) return new Map();
  const db = getDb();
  // Fetch all three sources for ALL addresses in parallel. The visual
  // label uses contact > known > identity priority, but the *routing*
  // signal (knownCategory / identityType) needs to be available even
  // when a contact label wins — otherwise users who labeled a router PDA
  // for clarity ("Marginfi flash-loan vault") would lose the protocol
  // signal and the row would leak back into the main list.
  const [contactRows, contactExtras, knownLabels, identityRecords] = await Promise.all([
    db.select({ address: contacts.address, label: contacts.label })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), inArray(contacts.address, addrs))),
    db.select({ address: contactAddresses.address, label: contacts.label })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), inArray(contactAddresses.address, addrs))),
    lookupKnownAddresses(addrs),
    resolveIdentities(addrs, identityOpts ?? {}),
  ]);
  const contactLabels = new Map(contactRows.map((c) => [c.address, c.label]));
  for (const e of contactExtras) {
    if (!contactLabels.has(e.address)) contactLabels.set(e.address, e.label);
  }

  const out = new Map<string, ResolvedLabel>();
  for (const addr of addrs) {
    const c = contactLabels.get(addr);
    const k = knownLabels.get(addr);
    const id = identityRecords.get(addr);
    let label: string | null = null;
    let labelKind: CounterpartyRow['labelKind'] = null;
    let domain: string | null = null;
    if (c) { label = c; labelKind = 'contact'; }
    else if (k) { label = k.name; labelKind = 'known'; }
    else if (id?.name) { label = id.name; labelKind = 'identity'; domain = id.domainNames[0] ?? null; }
    else if (id?.domainNames[0]) { label = id.domainNames[0]; labelKind = 'identity'; domain = id.domainNames[0]; }
    out.set(addr, {
      label,
      labelKind,
      domain,
      knownCategory: k?.category ?? null,
      identityType: id?.type ?? null,
    });
  }
  return out;
}

/** Address-level "is this a protocol PDA / system contract?" check.
 *  Contact labels are kept as the displayed name (see attachLabel) but
 *  they no longer pin a counterparty to the main list — users routinely
 *  label router/vault addresses for readability, not to override placement. */
function isRouterByLabel(lbl: ResolvedLabel | undefined): boolean {
  if (!lbl) return false;
  if (lbl.knownCategory && ROUTER_KNOWN_CATEGORIES.has(lbl.knownCategory)) return true;
  if (lbl.identityType === 'protocol') return true;
  return false;
}

function attachLabel(r: RawCounterpartyRow, labels: Map<string, ResolvedLabel>): CounterpartyRow {
  const lbl = labels.get(r.address) ?? { label: null, labelKind: null, domain: null };
  return {
    address: r.address,
    label: lbl.label,
    labelKind: lbl.labelKind,
    domain: lbl.domain,
    inflowUsd: r.inflowUsd,
    outflowUsd: r.outflowUsd,
    netUsd: r.inflowUsd - r.outflowUsd,
    txCount: r.txCount,
    legCount: r.legCount,
    lastSeen: new Date(r.lastSeen).toISOString(),
  };
}
