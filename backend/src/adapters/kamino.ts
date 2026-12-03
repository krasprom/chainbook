/**
 * Kamino positions adapter — discovers a wallet's klend obligations,
 * kvault shares, and kliquidity (CLMM) strategy positions.
 *
 * Live-only: no DB, no caching across requests beyond a short in-memory TTL.
 * The Kamino SDKs (klend-sdk, kliquidity-sdk, farms-sdk) total ~120MB on
 * disk and have heavy import-time cost, so the SDKs are loaded lazily on
 * first call and cached process-wide. Backend startup is unaffected when
 * nothing on the request path actually invokes Kamino.
 */
import type {
  KaminoPosition,
  KaminoLendPosition,
  KaminoVaultPosition,
  KaminoClmmPosition,
  KaminoFarmStakePosition,
  KaminoLegAmount,
  KaminoClmmDex,
  KaminoLendKind,
} from './kamino-types.js';
import { USD_STABLE_MINTS } from './prices.js';
import { BoundedMap } from '../lib/bounded-map.js';

export interface KaminoClient {
  getPositions(owner: string): Promise<KaminoPosition[]>;
  /** Sum of `valueUsd` across all positions, with klend_borrow flipped to
   *  negative. Used by Holdings to net borrows out of a wallet's exposure. */
  getNetUsd(owner: string): Promise<number>;
}

export interface KaminoClientOptions {
  rpcUrl: string;
  /** Test seam — replace the markets-discovery HTTP fetch. */
  fetchImpl?: typeof fetch;
  /** Override the markets API. Default: https://api.kamino.finance/kamino-market */
  marketsApi?: string;
  /** Per-wallet TTL for getPositions results, in ms. Default 60s. */
  cacheTtlMs?: number;
  /** Test seam — inject a pre-built SDK module surface. When provided, the
   *  factory skips the dynamic imports entirely. */
  sdkOverride?: KaminoSdkModules;
}

// ─── Lazy SDK loading ──────────────────────────────────────────────────────

export interface KaminoSdkModules {
  kit: typeof import('@solana/kit');
  klend: typeof import('@kamino-finance/klend-sdk');
  kliquidity: typeof import('@kamino-finance/kliquidity-sdk');
  utils: typeof import('@kamino-finance/kliquidity-sdk/dist/utils/utils');
  farms: typeof import('@kamino-finance/farms-sdk');
}

let sdkPromise: Promise<KaminoSdkModules> | null = null;

async function loadSdk(): Promise<KaminoSdkModules> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    const [kit, klend, kliquidity, utils, farms] = await Promise.all([
      import('@solana/kit'),
      import('@kamino-finance/klend-sdk'),
      import('@kamino-finance/kliquidity-sdk'),
      import('@kamino-finance/kliquidity-sdk/dist/utils/utils.js'),
      import('@kamino-finance/farms-sdk'),
    ]);
    return {
      kit,
      klend,
      kliquidity,
      utils: utils as unknown as KaminoSdkModules['utils'],
      farms,
    };
  })();
  return sdkPromise;
}

// ─── Markets discovery ─────────────────────────────────────────────────────

interface KaminoMarketDescriptor { name: string; lendingMarket: string }

const DEFAULT_MARKETS_API = 'https://api.kamino.finance/kamino-market';
const MARKETS_TTL_MS = 5 * 60 * 1000;

let marketsCache: { data: KaminoMarketDescriptor[]; ts: number } | null = null;

async function discoverMarkets(
  api: string,
  fetchImpl: typeof fetch,
): Promise<KaminoMarketDescriptor[]> {
  const now = Date.now();
  if (marketsCache && now - marketsCache.ts < MARKETS_TTL_MS) {
    return marketsCache.data;
  }
  const res = await fetchImpl(api);
  if (!res.ok) throw new Error(`Kamino markets API ${res.status}`);
  const data = (await res.json()) as KaminoMarketDescriptor[];
  marketsCache = { data, ts: now };
  return data;
}

// ─── Per-wallet result cache ───────────────────────────────────────────────

interface CachedResult { positions: KaminoPosition[]; ts: number }
const resultCache = new BoundedMap<string, CachedResult>(5000); // address-keyed; bound residency (DASH-005)
// In-flight de-dup: collapse concurrent cold-cache misses for the same wallet
// (e.g. /holdings and /defi loading together) into a single fetch instead of
// stampeding the paid RPC. Stores the running promise, cleared on settle.
const inflightPositions = new Map<string, Promise<KaminoPosition[]>>();

// ─── Helpers ───────────────────────────────────────────────────────────────

const TAG_LABEL: Record<number, string> = {
  0: 'Vanilla',
  1: 'Multiply',
  2: 'Lending',
  3: 'Leverage',
};

interface DecimalLike { toString(): string; toNumber(): number }

function decimalToString(d: DecimalLike): string {
  return d.toString();
}

function decimalToNumber(d: DecimalLike): number {
  const n = d.toNumber();
  return Number.isFinite(n) ? n : 0;
}

function classifyLendKind(tag: number, hasBorrows: boolean): KaminoLendKind {
  if (tag === 1) return 'klend_multiply';
  if (tag === 3) {
    // Leverage covers both long and short. We don't have signed-delta info
    // here, so we surface as long by default and TODO refine when we have a
    // robust short detector (heuristic: which leg is the volatile collateral
    // vs the stablecoin debt).
    return 'klend_long';
  }
  // Tag 0 (Vanilla) and tag 2 (Lending) are pure deposit/borrow; user's
  // intent ("am I lending or borrowing?") is encoded by whether borrows are
  // present.
  return hasBorrows ? 'klend_borrow' : 'klend_supply';
}

interface ObligationPositionLike {
  reserveAddress: { toString(): string };
  mintAddress: { toString(): string };
  amount: DecimalLike;
  marketValueRefreshed: DecimalLike;
  mintFactor: DecimalLike;
}

/**
 * Reserve looked up via `KaminoMarket.getReserveByAddress`. We only invoke
 * the two APY accessors here; both return a JS number that's already the
 * slot-compounded APY (decimal ratio) — see klend-sdk reserve.totalSupplyAPY:
 * `calculateAPYFromAPR((1+apr/SLOTS_PER_YEAR)^SLOTS_PER_YEAR - 1)`.
 *
 * `totalSupplyAPY` is net of `protocolTakeRatePct`; `totalBorrowAPY` is
 * gross of any borrow fees (origination, host fee).
 */
interface ReserveLike {
  totalSupplyAPY(slot: bigint): number;
  totalBorrowAPY(slot: bigint): number;
}

interface MarketLike {
  getReserveByAddress(addr: ReturnType<KaminoSdkModules['kit']['address']>): ReserveLike | undefined;
}

function legApyFromReserve(
  market: MarketLike | null,
  kit: KaminoSdkModules['kit'],
  reserveAddrStr: string,
  slot: bigint | null,
  side: 'supply' | 'borrow',
): number | null {
  if (!market || slot === null) return null;
  try {
    const reserve = market.getReserveByAddress(kit.address(reserveAddrStr));
    if (!reserve) return null;
    const apy = side === 'supply' ? reserve.totalSupplyAPY(slot) : reserve.totalBorrowAPY(slot);
    return Number.isFinite(apy) ? apy : null;
  } catch {
    return null;
  }
}

function legFromPosition(p: ObligationPositionLike, apy: number | null): KaminoLegAmount {
  // amount is in lamports (raw with decimals), mintFactor is 10**decimals.
  // amount/mintFactor gives native units.
  const raw = decimalToNumber(p.amount);
  const factor = decimalToNumber(p.mintFactor) || 1;
  const native = raw / factor;
  return {
    mint: p.mintAddress.toString(),
    amount: String(native),
    usd: decimalToNumber(p.marketValueRefreshed),
    apy,
  };
}

// ─── klend obligations ─────────────────────────────────────────────────────

// The Kamino SDKs declare narrowly-typed Rpc parameters that differ between
// klend / kvault / kliquidity (KaminoMarketRpcApi, SolanaRpcApi,
// SolanaRpcApiForTestClusters …). kit.createSolanaRpc returns a broad
// union covering main/test/dev clusters. The runtime surface is the same;
// we forward the rpc as `any` at the SDK boundary and keep the rest of the
// adapter typed.
type KaminoRpc = unknown;

interface KlendCtx {
  rpc: KaminoRpc;
  markets: KaminoMarketDescriptor[];
  sdk: KaminoSdkModules;
  /** Current chain slot for APY computation; null when fetch failed. */
  slot: bigint | null;
}

async function fetchKlendPositions(
  owner: string,
  ctx: KlendCtx,
  fetchedAt: string,
): Promise<KaminoLendPosition[]> {
  const { kit, klend } = ctx.sdk;
  const ownerAddr = kit.address(owner);
  const programId = klend.getProgramId('mainnet-beta');
  const out: KaminoLendPosition[] = [];

  // Each market is independent — load + scan in parallel; per-market failure
  // doesn't sink the others.
  const perMarket = await Promise.all(
    ctx.markets.map(async (m): Promise<KaminoLendPosition[]> => {
      try {
        // SDK signature is narrowly typed; pass the broad rpc through.
        type KaminoMarketLike = NonNullable<Awaited<ReturnType<typeof klend.KaminoMarket.load>>>;
        const loadAny = klend.KaminoMarket.load as unknown as (
          rpc: unknown,
          marketAddress: ReturnType<typeof kit.address>,
          recentSlotDurationMs: number,
          programId: ReturnType<typeof kit.address>,
          withReserves?: boolean,
        ) => Promise<KaminoMarketLike | null>;
        const market = await loadAny(
          ctx.rpc,
          kit.address(m.lendingMarket),
          klend.DEFAULT_RECENT_SLOT_DURATION_MS,
          programId,
          true,
        );
        if (!market) return [];
        const obligations = await market.getAllUserObligations(ownerAddr);
        const rows: KaminoLendPosition[] = [];
        // Type-narrow the market for our reserve-by-address lookup. KaminoMarket
        // implements MarketLike at runtime — we treat the SDK type as opaque
        // since its Rpc generic is too narrow for our broad rpc cast.
        const marketLike = market as unknown as MarketLike;
        for (const ob of obligations) {
          const deposits = [...ob.deposits.values()].map((p) =>
            legFromPosition(
              p,
              legApyFromReserve(marketLike, kit, p.reserveAddress.toString(), ctx.slot, 'supply'),
            ),
          );
          const borrows = [...ob.borrows.values()].map((p) =>
            legFromPosition(
              p,
              legApyFromReserve(marketLike, kit, p.reserveAddress.toString(), ctx.slot, 'borrow'),
            ),
          );
          // Drop empty obligations (closed positions still on-chain).
          if (deposits.length === 0 && borrows.length === 0) continue;
          const tag = ob.obligationTag;
          const kind = classifyLendKind(tag, borrows.length > 0);
          const stats = ob.refreshedStats;
          const netAccountUsd = decimalToNumber(stats.netAccountValue);
          const ltvNum = decimalToNumber(stats.loanToValue);
          const liqNum = decimalToNumber(stats.liquidationLtv);
          rows.push({
            kind,
            positionId: ob.obligationAddress.toString(),
            ownerAddress: owner,
            valueUsd: netAccountUsd,
            protocol: 'kamino',
            fetchedAt,
            market: m.lendingMarket,
            marketName: m.name ?? null,
            obligationAddress: ob.obligationAddress.toString(),
            tag,
            tagLabel: TAG_LABEL[tag] ?? `Unknown(${tag})`,
            deposits,
            borrows,
            ltv: borrows.length > 0 && ltvNum > 0 ? ltvNum : null,
            liquidationLtv: borrows.length > 0 && liqNum > 0 ? liqNum : null,
            netAccountUsd,
          });
        }
        return rows;
      } catch (err) {
        console.warn(`[kamino] klend market ${m.name} failed:`, err);
        return [];
      }
    }),
  );
  for (const arr of perMarket) out.push(...arr);
  return out;
}

// ─── kvaults ───────────────────────────────────────────────────────────────

interface KvaultCtx {
  rpc: KaminoRpc;
  sdk: KaminoSdkModules;
  /** Current chain slot for APY computation; null when fetch failed. */
  slot: bigint | null;
}

async function fetchKvaultPositions(
  owner: string,
  ctx: KvaultCtx,
  fetchedAt: string,
): Promise<KaminoVaultPosition[]> {
  const { kit, klend } = ctx.sdk;
  const ownerAddr = kit.address(owner);
  // KaminoManager constructor wants Rpc<SolanaRpcApi>; our broader rpc is
  // structurally compatible at runtime.
  const ManagerCtor = klend.KaminoManager as unknown as new (rpc: unknown) => InstanceType<typeof klend.KaminoManager>;
  const manager = new ManagerCtor(ctx.rpc);
  const sharesByVault = await manager.getUserSharesBalanceAllVaults(ownerAddr);

  const out: KaminoVaultPosition[] = [];
  // Conservatively serialize per-vault — each requires a vault state load
  // + exchange-rate calc. For most users the count is < 5 so latency is
  // dominated by SDK setup, not per-vault work.
  for (const [vaultAddr, shareInfo] of sharesByVault.entries()) {
    const totalShares = shareInfo.unstakedShares.add(shareInfo.stakedShares);
    if (totalShares.lte(0)) continue;
    try {
      const VaultCtor = klend.KaminoVault as unknown as new (
        rpc: unknown,
        vaultAddress: ReturnType<typeof kit.address>,
      ) => InstanceType<typeof klend.KaminoVault>;
      const vault = new VaultCtor(ctx.rpc, vaultAddr);
      const state = await vault.getState();
      // tokensPerShare is in native units of the underlying.
      const exchangeRate = await vault.getExchangeRate();
      const underlyingNative = totalShares.mul(exchangeRate);
      const underlyingMint = state.tokenMint.toString();
      // Pin USD-pegged stablecoins to $1 — invariant of the project, not a
      // feed value (see docs/context.md "USD-pegged stablecoins пинятся к 1.00 ВЕЗДЕ").
      // Non-stable underlyings keep valueUsd=0 here; dashboard.getHoldings
      // resolves their price via fetchCurrent when folding.
      const native = Number(decimalToString(underlyingNative));
      const valueUsd = USD_STABLE_MINTS.has(underlyingMint) ? native : 0;

      // Live net APY of the vault's current invested allocation. The SDK
      // also exposes `theoreticalAPY` (target weights from config); we use
      // `actualAPY` so the displayed yield matches what the vault is
      // actually earning right now. `getAPYs` reuses the vault-reserves
      // cache primed by the preceding `getExchangeRate` call, so this is
      // typically a single extra getMultipleAccounts at most.
      let apy: number | null = null;
      try {
        const vaultWithApys = vault as unknown as {
          getAPYs?: (slot?: bigint) => Promise<{ actualAPY: { netAPY: DecimalLike } }>;
        };
        if (typeof vaultWithApys.getAPYs === 'function') {
          const apys = ctx.slot !== null
            ? await vaultWithApys.getAPYs(ctx.slot)
            : await vaultWithApys.getAPYs();
          const n = decimalToNumber(apys.actualAPY.netAPY);
          if (Number.isFinite(n)) apy = n;
        }
      } catch (err) {
        console.warn(`[kamino] kvault ${vaultAddr.toString()} getAPYs failed:`, err);
      }

      out.push({
        kind: 'kvault',
        positionId: `${vaultAddr.toString()}:${state.sharesMint.toString()}`,
        ownerAddress: owner,
        valueUsd,
        protocol: 'kamino',
        fetchedAt,
        vaultAddress: vaultAddr.toString(),
        shareMint: state.sharesMint.toString(),
        shares: decimalToString(totalShares),
        underlyingMint,
        underlyingAmount: decimalToString(underlyingNative),
        apy,
      });
    } catch (err) {
      console.warn(`[kamino] kvault ${vaultAddr.toString()} failed:`, err);
    }
  }
  return out;
}

// ─── kliquidity (CLMM) ─────────────────────────────────────────────────────

interface KliquidityCtx {
  rpc: KaminoRpc;
  sdk: KaminoSdkModules;
}

async function fetchClmmPositions(
  owner: string,
  ctx: KliquidityCtx,
  fetchedAt: string,
): Promise<KaminoClmmPosition[]> {
  const { kit, kliquidity, utils } = ctx.sdk;
  const ownerAddr = kit.address(owner);
  // The Kamino class fingerprints "mainnet-beta" / "devnet" string and
  // wires program IDs accordingly. RPC is the same Helius client we built.
  const KaminoCtor = kliquidity.Kamino as unknown as new (
    cluster: 'mainnet-beta' | 'devnet',
    rpc: unknown,
  ) => InstanceType<typeof kliquidity.Kamino>;
  const kamino = new KaminoCtor('mainnet-beta', ctx.rpc);

  // Step 1: fetch the bare list of strategy positions held.
  const positions = await kamino.getUserPositions(ownerAddr);
  if (positions.length === 0) return [];

  // Step 2: per-position enrichment — strategy account (mints), share-data
  // (computed holdings + share price), range. Done in parallel; failures
  // degrade individual fields rather than dropping the row entirely.
  const out = await Promise.all(
    positions.map(async (p): Promise<KaminoClmmPosition | null> => {
      try {
        const strategy = await kamino.getStrategyByAddress(p.strategy);
        if (!strategy) return null;
        // ShareData = { balance: { tokenAAmounts, tokenBAmounts, computedHoldings (totalSum=USD) }, price: <kToken USD per share> }
        let shareData: Awaited<ReturnType<typeof kamino.getStrategyShareData>> | null = null;
        try {
          shareData = await kamino.getStrategyShareData(p.strategy);
        } catch (err) {
          console.warn(`[kamino] getStrategyShareData failed for ${p.strategy.toString()}:`, err);
        }
        let range: KaminoClmmPosition['range'] = null;
        try {
          const r = await kamino.getStrategyRange(p.strategy);
          // PositionRange shape varies by SDK version — coerce defensively.
          // Common fields: lowerPrice, upperPrice, poolPrice (in shareData.balance.prices).
          const lower = decimalToNumber((r as { lowerPrice?: DecimalLike }).lowerPrice ?? { toString: () => '0', toNumber: () => 0 });
          const upper = decimalToNumber((r as { upperPrice?: DecimalLike }).upperPrice ?? { toString: () => '0', toNumber: () => 0 });
          const current = shareData ? decimalToNumber(shareData.balance.prices.poolPrice) : 0;
          if (Number.isFinite(lower) && Number.isFinite(upper) && upper > 0) {
            range = { lower, upper, current, inRange: current >= lower && current <= upper };
          }
        } catch (err) {
          console.warn(`[kamino] getStrategyRange failed for ${p.strategy.toString()}:`, err);
        }

        // kliquidity-sdk's numberToDex THROWS on unknown values (NaN or a
        // new DEX kind it doesn't know about yet). The `?? 'ORCA'` fallback
        // only catches return-value undefineds, not throws — so wrap and
        // default explicitly. Without this a single rogue strategy aborts
        // the whole CLMM Promise.all and surfaces as a noisy error log.
        let dexLabel: KaminoClmmDex = 'ORCA';
        try {
          const n = Number(p.strategyDex);
          if (Number.isFinite(n)) {
            const v = utils.numberToDex(n);
            if (v) dexLabel = v as KaminoClmmDex;
          }
        } catch {
          // keep 'ORCA' fallback
        }

        // The user's slice of strategy holdings: shares × (per-share token amounts).
        // shareData.balance.tokenAAmounts is per-share token A; multiply by user shares.
        // BUT: getStrategyTokensHoldings returns the strategy's *total* holdings, not
        // user-scoped. shareData.balance.computedHoldings.totalSum is USD per share.
        // We compute user holdings as: userShares / totalShares × strategy holdings.
        const stratSharesIssued = decimalToNumber({
          toString: () => strategy.sharesIssued.toString(),
          toNumber: () => Number(strategy.sharesIssued),
        });
        const userShares = decimalToNumber(p.sharesAmount);
        const userShareFraction = stratSharesIssued > 0 ? userShares / stratSharesIssued : 0;

        const tokenAMint = strategy.tokenAMint.toString();
        const tokenBMint = strategy.tokenBMint.toString();
        const tokenADec = Number(strategy.tokenAMintDecimals);
        const tokenBDec = Number(strategy.tokenBMintDecimals);

        let tokenANative = 0;
        let tokenBNative = 0;
        let tokenAUsd = 0;
        let tokenBUsd = 0;
        let valueUsd = 0;

        if (shareData) {
          tokenANative = decimalToNumber(shareData.balance.tokenAAmounts) * userShareFraction;
          tokenBNative = decimalToNumber(shareData.balance.tokenBAmounts) * userShareFraction;
          const aPrice = shareData.balance.prices.aPrice
            ? decimalToNumber(shareData.balance.prices.aPrice)
            : 0;
          const bPrice = shareData.balance.prices.bPrice
            ? decimalToNumber(shareData.balance.prices.bPrice)
            : 0;
          tokenAUsd = tokenANative * aPrice;
          tokenBUsd = tokenBNative * bPrice;
          valueUsd = tokenAUsd + tokenBUsd;
        }

        // Decimals from on-chain are needed for client-side rendering of
        // exact balance; we expose native-unit strings here.
        const _ = { tokenADec, tokenBDec }; void _;

        return {
          kind: 'clmm',
          positionId: p.strategy.toString(),
          ownerAddress: owner,
          valueUsd,
          protocol: 'kamino',
          fetchedAt,
          strategy: p.strategy.toString(),
          shareMint: p.shareMint.toString(),
          shares: decimalToString(p.sharesAmount),
          dex: dexLabel,
          tokenA: { mint: tokenAMint, amount: String(tokenANative), usd: tokenAUsd },
          tokenB: { mint: tokenBMint, amount: String(tokenBNative), usd: tokenBUsd },
          range,
        };
      } catch (err) {
        console.warn(`[kamino] clmm strategy ${p.strategy.toString()} failed:`, err);
        return null;
      }
    }),
  );

  return out.filter((x): x is KaminoClmmPosition => x !== null);
}

// ─── farms (standalone-only: KMNO Staking, JLP boost, …) ───────────────────

interface FarmsCtx {
  rpc: KaminoRpc;
  sdk: KaminoSdkModules;
}

const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/**
 * Walks the user's farm UserState accounts and emits one position per
 * standalone farm with non-zero stake.
 *
 * "Standalone" = farmState.vaultId == 11111... AND farmState.strategyId
 * == 11111... — i.e. the farm is NOT bolted onto a Kamino vault or
 * kliquidity strategy. This filter is critical to avoid double-counting:
 * kvault / clmm positions already include their auto-farm yield in their
 * own underlyingAmount / token{A,B} legs.
 *
 * Points-only farms (stakedMint == 11111...) are also dropped — those have
 * no real stake, only reward tokens, and surfacing them as Holdings would
 * pollute the balance with zero-amount rows.
 */
async function fetchFarmStakePositions(
  owner: string,
  ctx: FarmsCtx,
  fetchedAt: string,
): Promise<KaminoFarmStakePosition[]> {
  const { kit, farms } = ctx.sdk;
  const ownerAddr = kit.address(owner);
  const FarmsCtor = farms.Farms as unknown as new (
    rpc: unknown,
  ) => InstanceType<typeof farms.Farms>;
  const f = new FarmsCtor(ctx.rpc);

  // Step 1: every UserState owned by the wallet (one per (user, farm,
  // userId) tuple). One getProgramAccounts under the hood.
  type UserAndKey = Awaited<ReturnType<typeof f.getAllUserStatesForUser>>[number];
  const userStates: UserAndKey[] = await f.getAllUserStatesForUser(ownerAddr);
  if (userStates.length === 0) return [];

  // Step 2: bulk-fetch the FarmState backing each UserState. A single
  // getMultipleAccounts; this is the cheapest way to learn each farm's
  // stakedMint / decimals / vaultId / strategyId / lockingDuration.
  const farmKeys = userStates.map((u) => u.userState.farmState);
  type FarmAndKey = Awaited<ReturnType<typeof f.getAllFarmStatesByPubkeys>>[number];
  const farmStates: FarmAndKey[] = await f.getAllFarmStatesByPubkeys(farmKeys);
  const farmByKey = new Map(farmStates.map((fk) => [fk.key.toString(), fk]));

  const out: KaminoFarmStakePosition[] = [];
  for (const u of userStates) {
    const farmKey = u.userState.farmState.toString();
    const farm = farmByKey.get(farmKey);
    if (!farm) continue;

    const stakedMint = farm.farmState.token.mint.toString();
    const stakedDecimals = Number(farm.farmState.token.decimals);
    const vaultId = farm.farmState.vaultId.toString();
    const strategyId = farm.farmState.strategyId.toString();

    // Filters: only standalone farms with a real fungible staked token.
    if (vaultId !== SYSTEM_PROGRAM || strategyId !== SYSTEM_PROGRAM) continue;
    if (stakedMint === SYSTEM_PROGRAM) continue;

    // SDK convention: activeStakeScaled is `lamports × WAD`. Helper does
    // `BN → Decimal(value/WAD) → Decimal(/10^decimals)` → native units.
    const activeNative = farms.lamportsToCollDecimal(
      farms.scaleDownWads(u.userState.activeStakeScaled),
      stakedDecimals,
    );
    const pendingNative = farms.lamportsToCollDecimal(
      farms.scaleDownWads(u.userState.pendingDepositStakeScaled),
      stakedDecimals,
    );
    const totalNative = activeNative.plus(pendingNative);
    if (totalNative.lte(0)) continue;

    // Pending rewards — most farms expose multiple slots but only a couple
    // are populated. Filter out empty slots (mint = 11111... or amount=0).
    // Reward amounts are u64 lamports (NOT WAD-scaled like activeStake).
    // Same-token rewards (typical KMNO Staking shape: stake KMNO, earn
    // KMNO) are folded into the staked balance so the dashboard reflects
    // total economic exposure to the staked mint, not just locked stake.
    const rewards: Array<{ mint: string; amount: string }> = [];
    // Use the SDK's Decimal flavor by accumulating via .plus() starting from
    // a native Decimal we already have (totalNative.times(0)) — avoids
    // pulling decimal.js as a direct dep from this adapter.
    let selfRewardsNative = totalNative.times(0);
    let hasSelfRewards = false;
    const rewardInfos = farm.farmState.rewardInfos;
    for (let i = 0; i < rewardInfos.length; i++) {
      const slot = rewardInfos[i];
      if (!slot) continue;
      const rewardMint = slot.token.mint.toString();
      if (rewardMint === SYSTEM_PROGRAM) continue;
      const rewardDecimals = Number(slot.token.decimals);
      const rawUnclaimed = u.userState.rewardsIssuedUnclaimed[i];
      if (!rawUnclaimed || rawUnclaimed.isZero()) continue;
      const native = farms.lamportsToCollDecimal(
        rawUnclaimed.toString(),
        rewardDecimals,
      );
      rewards.push({ mint: rewardMint, amount: native.toString() });
      if (rewardMint === stakedMint) {
        selfRewardsNative = selfRewardsNative.plus(native);
        hasSelfRewards = true;
      }
    }

    const lockingDuration = Number(farm.farmState.lockingDuration.toString());
    const lockingStart = Number(farm.farmState.lockingStartTimestamp.toString());
    const lockEndsAt = lockingDuration > 0 && lockingStart > 0
      ? lockingStart + lockingDuration
      : null;

    // Pin USD for known stables; leave non-stable rows at 0 here so
    // dashboard.getHoldings can top them up via fetchCurrent (mirrors the
    // kvault path).
    const fullNative = hasSelfRewards
      ? totalNative.plus(selfRewardsNative)
      : totalNative;
    const native = Number(fullNative.toString());
    const valueUsd = USD_STABLE_MINTS.has(stakedMint) ? native : 0;

    out.push({
      kind: 'farm_stake',
      positionId: `farm:${farmKey}:${u.key.toString()}`,
      ownerAddress: owner,
      valueUsd,
      protocol: 'kamino',
      fetchedAt,
      farmAddress: farmKey,
      userStateAddress: u.key.toString(),
      stakedMint,
      stakedDecimals,
      stakedAmount: fullNative.toString(),
      selfRewards: hasSelfRewards ? selfRewardsNative.toString() : null,
      rewards,
      lockEndsAt,
      // TODO: see KaminoFarmStakePosition.apy in kamino-types.ts —
      // farms-sdk requires reward+staked token USD prices we don't have a
      // cheap source for here. Leave null until we plumb a price callback
      // through KaminoClientOptions.
      apy: null,
    });
  }
  return out;
}

// ─── Factory ───────────────────────────────────────────────────────────────

export function createKaminoClient(opts: KaminoClientOptions): KaminoClient {
  if (!opts.rpcUrl) throw new Error('createKaminoClient: rpcUrl is required');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const marketsApi = opts.marketsApi ?? DEFAULT_MARKETS_API;
  const ttl = opts.cacheTtlMs ?? 60_000;

  async function getSdk(): Promise<KaminoSdkModules> {
    return opts.sdkOverride ?? loadSdk();
  }

  async function getPositions(owner: string): Promise<KaminoPosition[]> {
    const t = Date.now();
    const cached = resultCache.get(owner);
    if (cached && t - cached.ts < ttl) return cached.positions;

    const pending = inflightPositions.get(owner);
    if (pending) return pending;
    const p = fetchPositions(owner).finally(() => inflightPositions.delete(owner));
    inflightPositions.set(owner, p);
    return p;
  }

  async function fetchPositions(owner: string): Promise<KaminoPosition[]> {
    const t = Date.now();
    const sdk = await getSdk();
    const rpc: KaminoRpc = sdk.kit.createSolanaRpc(opts.rpcUrl);
    const fetchedAt = new Date().toISOString();

    // Markets list is shared between klend obligations and (potentially)
    // future kvault scoping. Discover once before fanning out.
    let markets: KaminoMarketDescriptor[] = [];
    try {
      markets = await discoverMarkets(marketsApi, fetchImpl);
    } catch (err) {
      console.warn('[kamino] markets discovery failed:', err);
    }

    // Single slot fetch shared across APY computations. klend reserve APYs
    // and kvault `getAPYs` both expect a slot; without one we leave APYs
    // null rather than silently quoting stale values. The kit rpc returns
    // a builder whose `.send()` resolves to the value — same pattern the
    // SDKs use internally.
    let slot: bigint | null = null;
    try {
      const rpcWithSlot = rpc as {
        getSlot?: (cfg?: { commitment: string }) => { send: () => Promise<bigint | number> };
      };
      if (typeof rpcWithSlot.getSlot === 'function') {
        const raw = await rpcWithSlot.getSlot({ commitment: 'confirmed' }).send();
        slot = typeof raw === 'bigint' ? raw : BigInt(raw);
      }
    } catch (err) {
      console.warn('[kamino] getSlot failed, APYs will be null:', err);
    }

    const [klendRes, kvaultRes, clmmRes, farmsRes] = await Promise.allSettled([
      fetchKlendPositions(owner, { rpc, markets, sdk, slot }, fetchedAt),
      fetchKvaultPositions(owner, { rpc, sdk, slot }, fetchedAt),
      fetchClmmPositions(owner, { rpc, sdk }, fetchedAt),
      fetchFarmStakePositions(owner, { rpc, sdk }, fetchedAt),
    ]);

    const positions: KaminoPosition[] = [];
    if (klendRes.status === 'fulfilled') positions.push(...klendRes.value);
    else console.warn('[kamino] klend branch failed:', klendRes.reason);
    if (kvaultRes.status === 'fulfilled') positions.push(...kvaultRes.value);
    else console.warn('[kamino] kvault branch failed:', kvaultRes.reason);
    if (clmmRes.status === 'fulfilled') positions.push(...clmmRes.value);
    else console.warn('[kamino] clmm branch failed:', clmmRes.reason);
    if (farmsRes.status === 'fulfilled') positions.push(...farmsRes.value);
    else console.warn('[kamino] farms branch failed:', farmsRes.reason);

    positions.sort((a, b) => b.valueUsd - a.valueUsd);
    resultCache.set(owner, { positions, ts: t });
    return positions;
  }

  async function getNetUsd(owner: string): Promise<number> {
    const positions = await getPositions(owner);
    let total = 0;
    for (const p of positions) {
      total += p.kind === 'klend_borrow' ? -p.valueUsd : p.valueUsd;
    }
    return total;
  }

  return { getPositions, getNetUsd };
}

/** Test helper: drop every memoised cache so adapters are deterministic. */
export function _resetKaminoCachesForTests(): void {
  marketsCache = null;
  resultCache.clear();
  inflightPositions.clear();
  sdkPromise = null;
}
