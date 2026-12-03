/**
 * Meteora positions adapter — discovers a wallet's DLMM concentrated
 * liquidity, DAMM v2 (cp-amm) positions, and Stake-for-fee (m3m3)
 * escrows.
 *
 * Live-only: no DB, no caching across requests beyond a short in-memory
 * TTL. The Meteora SDKs are CJS-bundled with their own anchor copies
 * (~19MB on disk total), so we lazy-load on first call and cache
 * process-wide. Backend startup is unaffected when nothing on the request
 * path actually invokes Meteora.
 *
 * Each branch (DLMM / DAMM v2 / m3m3) is fetched in parallel via
 * `Promise.allSettled` — a single SDK failure only drops its own branch.
 *
 * Out of scope for v1: DAMM v1 (Mercurial AMM), Mercurial dynamic-vaults,
 * farming-sdk, alpha-vault. Those SDKs have no "by-user" discovery method;
 * surfacing them would require either Meteora's app API (no public
 * per-user endpoint exists) or a curated mint list. See deferred TODO.
 */
import { createRequire } from 'node:module';
import type {
  MeteoraPosition,
  MeteoraDlmmPosition,
  MeteoraDammV2Position,
  MeteoraM3m3Position,
  MeteoraLegAmount,
} from './meteora-types.js';
import { USD_STABLE_MINTS } from './prices.js';
import { BoundedMap } from '../lib/bounded-map.js';

// Meteora's published packages are CJS-only and use
// `Object.defineProperty(exports, ...)` for the BN re-export from anchor.
// Node's ESM named-import detector misses defineProperty exports, so
// `import('@meteora-ag/dlmm')` blows up with "does not provide an export
// named 'BN'". `createRequire` bypasses ESM analysis and gives us the CJS
// surface directly.
const requireFromHere = createRequire(import.meta.url);

export interface MeteoraClient {
  getPositions(owner: string): Promise<MeteoraPosition[]>;
  /** Sum of `valueUsd` across all positions. Meteora positions are net-long
   *  by construction (no debt surfaced in v1), so this is just a plain sum
   *  — kept symmetric with KaminoClient.getNetUsd. */
  getNetUsd(owner: string): Promise<number>;
}

export interface MeteoraClientOptions {
  rpcUrl: string;
  /** Per-wallet TTL for getPositions results, in ms. Default 60s. */
  cacheTtlMs?: number;
  /** Test seam — inject a pre-built SDK module surface. When provided, the
   *  factory skips the dynamic imports entirely. */
  sdkOverride?: MeteoraSdkModules;
}

// ─── SDK runtime shapes ────────────────────────────────────────────────────
//
// We model only the surface the adapter actually calls so the test seam
// (`sdkOverride`) stays tractable. Each section below is a structural
// "what the SDK looks like at runtime" — the real packages publish much
// larger types, but we don't need them.

interface BNLike { toString(): string }

type Web3Module = typeof import('@solana/web3.js');
/** `require('bn.js')` returns the BN class itself (no `default`). */
type BNCtor = new (val: string | number | BNLike) => BNLike & {
  add(o: BNLike): BNCtorInstance;
  isZero(): boolean;
};
type BNCtorInstance = ReturnType<BNCtor extends new (...a: never) => infer R ? () => R : never>;
type AnyConnection = import('@solana/web3.js').Connection;
type AnyPubkey = import('@solana/web3.js').PublicKey;

// ── DLMM ──
//
// `require('@meteora-ag/dlmm')` returns the DLMM class itself (the
// publisher does `module.exports = exports.default` and re-attaches the
// rest of the named exports as properties of the class). We only call
// the static method.
interface DlmmStaticPosition {
  publicKey: { toString(): string };
  positionData: {
    totalXAmount: string;       // raw lamport string
    totalYAmount: string;       // raw lamport string
    lowerBinId: number;
    upperBinId: number;
    feeX: BNLike;
    feeY: BNLike;
  };
}
interface DlmmPositionInfo {
  publicKey: AnyPubkey;
  lbPair: { activeId: number };
  /** TokenReserve.publicKey is the *mint* (verified empirically against
   *  on-chain pair state) — `mint` is the Mint account itself with
   *  `decimals`. The SDK type doesn't make this clear so we re-document. */
  tokenX: { mint: { decimals: number }; publicKey: { toString(): string } };
  tokenY: { mint: { decimals: number }; publicKey: { toString(): string } };
  lbPairPositionsData: DlmmStaticPosition[];
}
interface DlmmStatic {
  getAllLbPairPositionsByUser(
    conn: AnyConnection,
    user: AnyPubkey,
  ): Promise<Map<string, DlmmPositionInfo>>;
}

// ── DAMM v2 (cp-amm) ──
interface CpAmmPositionEntry {
  positionNftAccount: { toString(): string };
  position: { toString(): string };
  positionState: {
    pool: { toString(): string };
    /** Position's locked + unlocked liquidity (Q64 BN). The user's full
     *  redeemable amount is unlocked + permanent + vested. */
    unlockedLiquidity: BNLike;
    permanentLockedLiquidity: BNLike;
    vestedLiquidity: BNLike;
  };
}
interface CpAmmPoolState {
  tokenAMint: { toString(): string };
  tokenBMint: { toString(): string };
  sqrtPrice: BNLike;
  sqrtMinPrice: BNLike;
  sqrtMaxPrice: BNLike;
  liquidity: BNLike;
  collectFeeMode: number;
}
interface CpAmmInstance {
  getPositionsByUser(user: AnyPubkey): Promise<CpAmmPositionEntry[]>;
  fetchPoolState(pool: AnyPubkey): Promise<CpAmmPoolState>;
  getWithdrawQuote(params: {
    liquidityDelta: BNLike;
    minSqrtPrice: BNLike;
    maxSqrtPrice: BNLike;
    sqrtPrice: BNLike;
    collectFeeMode: number;
    tokenAAmount: BNLike;
    tokenBAmount: BNLike;
    liquidity: BNLike;
  }): { outAmountA: BNLike; outAmountB: BNLike };
}
interface CpAmmCtor {
  new (conn: AnyConnection): CpAmmInstance;
}

// ── m3m3 (Stake-for-fee) ──
//
// `getAllStakedVaultByUser` returns an array where each entry is the
// fully-decoded view of the user's position in one fee-vault — no
// follow-up `create()` calls required:
//
//   { stake, vault, unstake, unclaimFee, poolInfoAccounts }
//
//   stake     — stakeEscrow account fields (owner, vault, stakeAmount, ...)
//   vault     — feeVault account fields (stakeMint, quoteMint, pool, ...)
//   unclaimFee.feeA / feeB — pending fee BNs in stakeMint / quoteMint units
//
// (The SDK's typedefs lag behind the runtime shape, so we model what the
// current bundle actually returns.)
interface M3m3StakedEntry {
  stake: {
    owner: { toString(): string };
    vault: { toString(): string };
    stakeAmount: BNLike;
  };
  vault: {
    stakeMint: { toString(): string };
    quoteMint: { toString(): string };
    pool: { toString(): string };
  };
  unclaimFee: {
    feeA: BNLike;
    feeB: BNLike;
  };
}
interface M3m3Static {
  getAllStakedVaultByUser(conn: AnyConnection, user: AnyPubkey): Promise<M3m3StakedEntry[]>;
}

/**
 * The Meteora SDKs publish their CJS bundles with a slightly funky
 * `module.exports = exports.default` interop trick: requiring
 * `@meteora-ag/dlmm` returns the DLMM class itself (with the rest of the
 * named exports attached as properties), `@meteora-ag/cp-amm-sdk` is a
 * namespace whose `.CpAmm` is the constructor, and `@meteora-ag/m3m3` is
 * a namespace whose `.default` is the StakeForFee class. We model those
 * shapes here so tests can construct stubs in the same form.
 */
export interface MeteoraSdkModules {
  web3: Web3Module;
  /** require('bn.js') — the BN constructor. */
  BN: BNCtor;
  /** require('@meteora-ag/dlmm') — already the DLMM class. */
  dlmm: DlmmStatic;
  /** require('@meteora-ag/cp-amm-sdk').CpAmm — the constructor. */
  cpAmm: { CpAmm: CpAmmCtor };
  /** require('@meteora-ag/m3m3').default — the StakeForFee class. */
  m3m3: { default: M3m3Static };
}

// ─── Lazy SDK loading ──────────────────────────────────────────────────────

let sdkPromise: Promise<MeteoraSdkModules> | null = null;

async function loadSdk(): Promise<MeteoraSdkModules> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    // Synchronous `requireFromHere` is fine here — we still wrap in
    // Promise so the (cached) call shape is uniform with Kamino's loader.
    const web3 = requireFromHere('@solana/web3.js') as Web3Module;
    const BN = requireFromHere('bn.js') as BNCtor;
    const dlmm = requireFromHere('@meteora-ag/dlmm') as DlmmStatic;
    const cpAmm = requireFromHere('@meteora-ag/cp-amm-sdk') as { CpAmm: CpAmmCtor };
    const m3m3 = requireFromHere('@meteora-ag/m3m3') as { default: M3m3Static };
    return { web3, BN, dlmm, cpAmm, m3m3 };
  })();
  return sdkPromise;
}

// ─── Per-wallet result cache ───────────────────────────────────────────────

interface CachedResult { positions: MeteoraPosition[]; ts: number }
const resultCache = new BoundedMap<string, CachedResult>(5000); // address-keyed; bound residency (DASH-005)
// In-flight de-dup: collapse concurrent cold-cache misses for one wallet into a
// single fetch instead of stampeding the paid RPC.
const inflightPositions = new Map<string, Promise<MeteoraPosition[]>>();

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Native units = lamports / 10^decimals. Returns a JS string to keep
 * precision (the adapter never loses BN precision until the leg is
 * folded into a USD number, which is already a float at the dashboard
 * layer).
 */
function lamportsToNative(lamports: BNLike, decimals: number): string {
  const s = lamports.toString();
  if (decimals === 0) return s;
  const negative = s.startsWith('-');
  const digits = negative ? s.slice(1) : s;
  if (digits.length <= decimals) {
    const padded = digits.padStart(decimals + 1, '0');
    const whole = padded.slice(0, padded.length - decimals);
    const frac = padded.slice(padded.length - decimals).replace(/0+$/, '');
    return (negative ? '-' : '') + (frac.length === 0 ? whole : `${whole}.${frac}`);
  }
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return (negative ? '-' : '') + (frac.length === 0 ? whole : `${whole}.${frac}`);
}

function priceLeg(mint: string, native: string): MeteoraLegAmount {
  const usd = USD_STABLE_MINTS.has(mint) ? Number(native) : 0;
  return { mint, amount: native, usd };
}

/**
 * Read the `decimals` byte from each SPL Mint account. Single
 * `getMultipleAccountsInfo` per 100-mint chunk — much cheaper than
 * `getMint` per-mint. Token-2022 mints share the same first-44-byte
 * layout as legacy SPL, so the offset is identical.
 *
 * Returns a Map keyed by mint pubkey string. Mints we couldn't decode
 * are absent — callers should treat "missing" as decimals=0 (over-counts
 * native units rather than under-counts USD).
 */
async function fetchMintDecimals(
  connection: AnyConnection,
  web3: Web3Module,
  mints: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const CHUNK = 100;
  for (let i = 0; i < mints.length; i += CHUNK) {
    const slice = mints.slice(i, i + CHUNK);
    let infos: Array<{ data: Buffer | Uint8Array } | null>;
    try {
      const pks = slice.map((m) => new web3.PublicKey(m));
      infos = (await connection.getMultipleAccountsInfo(pks)) as Array<
        { data: Buffer | Uint8Array } | null
      >;
    } catch (err) {
      console.warn('[meteora] getMultipleAccountsInfo for mint decimals failed:', err);
      continue;
    }
    for (let j = 0; j < slice.length; j++) {
      const info = infos[j];
      const mint = slice[j];
      if (!info || !mint) continue;
      const data = info.data as Uint8Array;
      // SPL Mint layout: 0..36 mint authority, 36..44 supply, 44 decimals (u8).
      if (data.length > 44) {
        const dec = data[44];
        if (typeof dec === 'number') out.set(mint, dec);
      }
    }
  }
  return out;
}

// ─── DLMM ──────────────────────────────────────────────────────────────────

interface DlmmCtx { connection: AnyConnection; sdk: MeteoraSdkModules }

/**
 * Pulls every DLMM position for the user, grouped by lbPair. Positions
 * within the same pair are summed (totalXAmount / totalYAmount across
 * the user's entries) so Holdings sees one row per pair, not per
 * rebalance event.
 *
 * `positionData.total*Amount` is the *redeemable* amount the user would
 * receive on close (fees not yet claimed are NOT included here — they're
 * surfaced separately as `feeX/feeY` for UI display only, to avoid
 * double-counting after the user later claims).
 */
async function fetchDlmmPositions(
  owner: string,
  ctx: DlmmCtx,
  fetchedAt: string,
): Promise<MeteoraDlmmPosition[]> {
  const { web3, dlmm } = ctx.sdk;
  const ownerPk = new web3.PublicKey(owner);
  const byPair = await dlmm.getAllLbPairPositionsByUser(ctx.connection, ownerPk);

  const out: MeteoraDlmmPosition[] = [];
  for (const [lbPairAddr, info] of byPair.entries()) {
    if (info.lbPairPositionsData.length === 0) continue;
    const mintX = info.tokenX.publicKey.toString();
    const mintY = info.tokenY.publicKey.toString();
    const decX = info.tokenX.mint.decimals;
    const decY = info.tokenY.mint.decimals;

    let totalX = 0;
    let totalY = 0;
    let feeX = 0;
    let feeY = 0;
    let lower = Number.POSITIVE_INFINITY;
    let upper = Number.NEGATIVE_INFINITY;
    const positionAddrs: string[] = [];
    for (const lbp of info.lbPairPositionsData) {
      totalX += Number(lamportsToNative({ toString: () => lbp.positionData.totalXAmount }, decX));
      totalY += Number(lamportsToNative({ toString: () => lbp.positionData.totalYAmount }, decY));
      feeX += Number(lamportsToNative(lbp.positionData.feeX, decX));
      feeY += Number(lamportsToNative(lbp.positionData.feeY, decY));
      if (lbp.positionData.lowerBinId < lower) lower = lbp.positionData.lowerBinId;
      if (lbp.positionData.upperBinId > upper) upper = lbp.positionData.upperBinId;
      positionAddrs.push(lbp.publicKey.toString());
    }
    if (totalX === 0 && totalY === 0) continue;

    const tokenX = priceLeg(mintX, String(totalX));
    const tokenY = priceLeg(mintY, String(totalY));
    const activeBinId = info.lbPair.activeId;
    const range = Number.isFinite(lower) && Number.isFinite(upper)
      ? {
          lowerBinId: lower,
          upperBinId: upper,
          activeBinId,
          inRange: activeBinId >= lower && activeBinId <= upper,
        }
      : null;

    out.push({
      kind: 'dlmm',
      positionId: `dlmm:${lbPairAddr}`,
      ownerAddress: owner,
      valueUsd: tokenX.usd + tokenY.usd,
      protocol: 'meteora',
      fetchedAt,
      lbPair: lbPairAddr,
      positionAddresses: positionAddrs,
      tokenX,
      tokenY,
      range,
      fees: { x: String(feeX), y: String(feeY) },
    });
  }
  return out;
}

// ─── DAMM v2 (cp-amm) ──────────────────────────────────────────────────────

interface DammV2Ctx { connection: AnyConnection; sdk: MeteoraSdkModules }

/**
 * For each DAMM v2 position the user holds (as an NFT), compute the
 * redeemable amounts of tokenA / tokenB.
 *
 * SDK calls used:
 *   - `client.getPositionsByUser(owner)` → `[{ positionNftAccount, position, positionState }]`
 *   - `client.fetchPoolState(pool)` → PoolState with sqrtPrice + bounds + liquidity
 *   - `client.getWithdrawQuote({ liquidityDelta, sqrtPrice, sqrtMinPrice, sqrtMaxPrice, ... })`
 *
 * We pass *full* liquidity (unlocked + permanent + vested) as
 * `liquidityDelta` — this mirrors what the user would receive if the
 * entire position were unwound. Locked / vesting portions are still
 * economically owned by the user; surfacing only the unlocked slice
 * understates real exposure.
 */
async function fetchDammV2Positions(
  owner: string,
  ctx: DammV2Ctx,
  fetchedAt: string,
): Promise<MeteoraDammV2Position[]> {
  const { web3, BN, cpAmm } = ctx.sdk;
  const ownerPk = new web3.PublicKey(owner);
  const client = new cpAmm.CpAmm(ctx.connection);
  const positions = await client.getPositionsByUser(ownerPk);
  if (positions.length === 0) return [];

  // Pass 1: fan-out pool state loads. Cache so users with multiple
  // positions in the same pool only pay once.
  const poolCache = new Map<string, CpAmmPoolState>();
  const poolByPosition = new Map<string, CpAmmPoolState>();
  const mintsToResolve = new Set<string>();
  await Promise.all(
    positions.map(async (p) => {
      const poolKey = p.positionState.pool.toString();
      try {
        let state = poolCache.get(poolKey);
        if (!state) {
          state = await client.fetchPoolState(new web3.PublicKey(poolKey));
          poolCache.set(poolKey, state);
        }
        poolByPosition.set(p.position.toString(), state);
        mintsToResolve.add(state.tokenAMint.toString());
        mintsToResolve.add(state.tokenBMint.toString());
      } catch (err) {
        console.warn(`[meteora] damm_v2 fetchPoolState failed for ${poolKey}:`, err);
      }
    }),
  );

  // Pass 2: resolve token decimals via getMultipleAccountsInfo.
  const decimalsByMint = await fetchMintDecimals(ctx.connection, web3, [...mintsToResolve]);

  // Pass 3: per position, compute the withdraw quote.
  const out: MeteoraDammV2Position[] = [];
  for (const p of positions) {
    const state = poolByPosition.get(p.position.toString());
    if (!state) continue;
    const totalLiq = new BN(p.positionState.unlockedLiquidity.toString())
      .add(new BN(p.positionState.permanentLockedLiquidity.toString()))
      .add(new BN(p.positionState.vestedLiquidity.toString()));
    if (totalLiq.isZero()) continue;

    let outA: BNLike, outB: BNLike;
    try {
      const quote = client.getWithdrawQuote({
        liquidityDelta: totalLiq,
        minSqrtPrice: new BN(state.sqrtMinPrice.toString()),
        maxSqrtPrice: new BN(state.sqrtMaxPrice.toString()),
        sqrtPrice: new BN(state.sqrtPrice.toString()),
        collectFeeMode: state.collectFeeMode,
        tokenAAmount: new BN(0),
        tokenBAmount: new BN(0),
        liquidity: new BN(state.liquidity.toString()),
      });
      outA = quote.outAmountA;
      outB = quote.outAmountB;
    } catch (err) {
      console.warn(`[meteora] damm_v2 getWithdrawQuote failed for ${p.position.toString()}:`, err);
      continue;
    }

    const mintA = state.tokenAMint.toString();
    const mintB = state.tokenBMint.toString();
    const decA = decimalsByMint.get(mintA) ?? 0;
    const decB = decimalsByMint.get(mintB) ?? 0;
    const tokenA = priceLeg(mintA, lamportsToNative(outA, decA));
    const tokenB = priceLeg(mintB, lamportsToNative(outB, decB));

    out.push({
      kind: 'damm_v2',
      positionId: `damm_v2:${p.position.toString()}`,
      ownerAddress: owner,
      valueUsd: tokenA.usd + tokenB.usd,
      protocol: 'meteora',
      fetchedAt,
      pool: p.positionState.pool.toString(),
      positionAddress: p.position.toString(),
      positionNftAccount: p.positionNftAccount.toString(),
      tokenA,
      tokenB,
    });
  }
  return out;
}

// ─── M3M3 (Stake-for-fee) ──────────────────────────────────────────────────

interface M3m3Ctx { connection: AnyConnection; sdk: MeteoraSdkModules }

/**
 * Discover every fee-vault the user has staked into.
 *
 * `StakeForFee.getAllStakedVaultByUser` returns the user's stakeEscrow +
 * the matching feeVault account fields + the pending fee BNs in a single
 * call (it batches `getProgramAccounts` and `getMultiple` under the hood).
 * No per-vault follow-up needed.
 *
 * Decimals for stakeMint + quoteMint are not in the SDK response; we
 * resolve them with one `getMultipleAccountsInfo` call across all unique
 * mints in the user's escrows.
 */
async function fetchM3m3Positions(
  owner: string,
  ctx: M3m3Ctx,
  fetchedAt: string,
): Promise<MeteoraM3m3Position[]> {
  const { web3, m3m3 } = ctx.sdk;
  const ownerPk = new web3.PublicKey(owner);

  let staked: M3m3StakedEntry[];
  try {
    staked = await m3m3.default.getAllStakedVaultByUser(ctx.connection, ownerPk);
  } catch (err) {
    console.warn('[meteora] m3m3 getAllStakedVaultByUser failed:', err);
    return [];
  }
  if (staked.length === 0) return [];

  // Resolve every unique mint's decimals up front — single
  // getMultipleAccountsInfo for the whole branch.
  const allMints = new Set<string>();
  for (const e of staked) {
    allMints.add(e.vault.stakeMint.toString());
    allMints.add(e.vault.quoteMint.toString());
  }
  const decimalsByMint = await fetchMintDecimals(ctx.connection, web3, [...allMints]);

  const out: MeteoraM3m3Position[] = [];
  for (const entry of staked) {
    const stakedMint = entry.vault.stakeMint.toString();
    const quoteMint = entry.vault.quoteMint.toString();
    const stakedDecimals = decimalsByMint.get(stakedMint) ?? 0;
    const quoteDecimals = decimalsByMint.get(quoteMint) ?? 0;
    const vaultAddr = entry.stake.vault.toString();

    const stakedNative = lamportsToNative(entry.stake.stakeAmount, stakedDecimals);
    if (Number(stakedNative) <= 0) continue;
    const valueUsd = USD_STABLE_MINTS.has(stakedMint) ? Number(stakedNative) : 0;

    const rewards: Array<{ mint: string; amount: string }> = [];
    if (entry.unclaimFee.feeA.toString() !== '0') {
      rewards.push({ mint: stakedMint, amount: lamportsToNative(entry.unclaimFee.feeA, stakedDecimals) });
    }
    if (entry.unclaimFee.feeB.toString() !== '0') {
      rewards.push({ mint: quoteMint, amount: lamportsToNative(entry.unclaimFee.feeB, quoteDecimals) });
    }

    // The stakeEscrow PDA is derived deterministically from (vault, owner)
    // but the SDK doesn't return it in this entry shape. We synthesize a
    // stable position key from (vault, owner) — same uniqueness guarantee.
    const positionId = `m3m3:${vaultAddr}:${owner}`;

    out.push({
      kind: 'm3m3_stake',
      positionId,
      ownerAddress: owner,
      valueUsd,
      protocol: 'meteora',
      fetchedAt,
      vaultAddress: vaultAddr,
      stakeEscrowAddress: positionId,
      stakedMint,
      stakedDecimals,
      stakedAmount: stakedNative,
      rewards,
    });
  }
  return out;
}

// ─── Factory ───────────────────────────────────────────────────────────────

export function createMeteoraClient(opts: MeteoraClientOptions): MeteoraClient {
  if (!opts.rpcUrl) throw new Error('createMeteoraClient: rpcUrl is required');
  const ttl = opts.cacheTtlMs ?? 60_000;

  async function getSdk(): Promise<MeteoraSdkModules> {
    return opts.sdkOverride ?? loadSdk();
  }

  async function getPositions(owner: string): Promise<MeteoraPosition[]> {
    const t = Date.now();
    const cached = resultCache.get(owner);
    if (cached && t - cached.ts < ttl) return cached.positions;

    const pending = inflightPositions.get(owner);
    if (pending) return pending;
    const p = fetchPositions(owner).finally(() => inflightPositions.delete(owner));
    inflightPositions.set(owner, p);
    return p;
  }

  async function fetchPositions(owner: string): Promise<MeteoraPosition[]> {
    const t = Date.now();
    const sdk = await getSdk();
    // 'confirmed' so positions reflect already-finalized state; LP / stake
    // additions older than a slot or two will be visible.
    const connection = new sdk.web3.Connection(opts.rpcUrl, 'confirmed');
    const fetchedAt = new Date().toISOString();

    const [dlmmRes, dammRes, m3m3Res] = await Promise.allSettled([
      fetchDlmmPositions(owner, { connection, sdk }, fetchedAt),
      fetchDammV2Positions(owner, { connection, sdk }, fetchedAt),
      fetchM3m3Positions(owner, { connection, sdk }, fetchedAt),
    ]);

    const positions: MeteoraPosition[] = [];
    if (dlmmRes.status === 'fulfilled') positions.push(...dlmmRes.value);
    else console.warn('[meteora] dlmm branch failed:', dlmmRes.reason);
    if (dammRes.status === 'fulfilled') positions.push(...dammRes.value);
    else console.warn('[meteora] damm_v2 branch failed:', dammRes.reason);
    if (m3m3Res.status === 'fulfilled') positions.push(...m3m3Res.value);
    else console.warn('[meteora] m3m3 branch failed:', m3m3Res.reason);

    positions.sort((a, b) => b.valueUsd - a.valueUsd);
    resultCache.set(owner, { positions, ts: t });
    return positions;
  }

  async function getNetUsd(owner: string): Promise<number> {
    const positions = await getPositions(owner);
    return positions.reduce((s, p) => s + p.valueUsd, 0);
  }

  return { getPositions, getNetUsd };
}

/** Test helper: drop every memoised cache so adapters are deterministic. */
export function _resetMeteoraCachesForTests(): void {
  resultCache.clear();
  inflightPositions.clear();
  sdkPromise = null;
}
