/**
 * Public types for the Kamino adapter.
 *
 * The protocol surface is heterogeneous (lending obligations, vault shares,
 * concentrated-liquidity strategies), so positions are exposed as a
 * discriminated union keyed on `kind`. Callers should pattern-match on
 * `kind` to access kind-specific fields safely.
 *
 * Live-only — none of these are persisted; we recompute on demand and cache
 * for 60s per wallet inside the adapter.
 */

export type KaminoLendKind =
  | 'klend_supply'
  | 'klend_borrow'
  | 'klend_multiply'
  | 'klend_long'
  | 'klend_short';

export type KaminoPositionKind =
  | KaminoLendKind
  | 'kvault'
  | 'clmm'
  | 'farm_stake';

export interface KaminoPositionBase {
  kind: KaminoPositionKind;
  /** Stable identifier for this position — obligation address, vault
   *  address (suffixed with the share-mint when needed), or strategy
   *  address. Used as React-style key on the frontend. */
  positionId: string;
  ownerAddress: string;
  /** Net USD value of this position. For klend_borrow / klend_multiply /
   *  klend_long / klend_short this is the obligation's `netAccountValue`
   *  (deposits − borrows). */
  valueUsd: number;
  protocol: 'kamino';
  fetchedAt: string;
}

export interface KaminoLegAmount {
  mint: string;
  /** Native units (decimals already applied), as a JS string. */
  amount: string;
  usd: number;
  /**
   * Annualised yield for this leg, as a decimal ratio (0.07 = 7%, NOT a
   * percent). For klend deposits this is the reserve's supply APY (already
   * net of `protocolTakeRatePct`); for borrows it's the reserve's borrow
   * APY (cost). Null when the SDK couldn't compute it (no reserve loaded,
   * RPC failure, slot unavailable). Kvault / CLMM legs leave this null —
   * vault APY surfaces on the position itself, not per leg.
   */
  apy?: number | null;
}

export interface KaminoLendPosition extends KaminoPositionBase {
  kind: KaminoLendKind;
  market: string;
  marketName: string | null;
  obligationAddress: string;
  /** Raw `obligationTag` enum value from on-chain state. */
  tag: number;
  /** Decoded label: 'Vanilla' | 'Multiply' | 'Lending' | 'Leverage'. */
  tagLabel: string;
  deposits: KaminoLegAmount[];
  borrows: KaminoLegAmount[];
  /** UI-suitable LTV (deposits/borrows weighted) as a decimal ratio (e.g.
   *  0.42 = 42%). Null when no borrows. */
  ltv: number | null;
  /** UI-suitable liquidation LTV. Null when no borrows. */
  liquidationLtv: number | null;
  /** Net account value in USD (deposits − borrows). Same as `valueUsd`. */
  netAccountUsd: number;
}

export interface KaminoVaultPosition extends KaminoPositionBase {
  kind: 'kvault';
  vaultAddress: string;
  shareMint: string;
  /** Raw share balance (native units, decimals already applied), as string. */
  shares: string;
  /** Underlying asset the vault holds (USDC, SOL, etc). */
  underlyingMint: string;
  /** Native units of the underlying claimable for the user's shares. */
  underlyingAmount: string;
  /**
   * Net APY (gross yield − performance fee − management fee) of the vault's
   * **current** invested allocation, as a decimal ratio (0.07 = 7%, NOT a
   * percent). Sourced from `KaminoVault.getAPYs(slot).actualAPY.netAPY`,
   * which slot-compounds each underlying reserve's supply APR weighted by
   * the live invested amount. Null when the SDK call failed (slot fetch,
   * reserve load, etc).
   *
   * Note: `actualAPY` reflects what's currently earned; the SDK also
   * exposes `theoreticalAPY` (target weights). We surface actual since
   * the user wants "what yield am I getting right now".
   */
  apy: number | null;
}

export type KaminoClmmDex = 'ORCA' | 'RAYDIUM' | 'METEORA';

export interface KaminoClmmPosition extends KaminoPositionBase {
  kind: 'clmm';
  strategy: string;
  shareMint: string;
  /** Raw share balance (kToken native units, decimals already applied). */
  shares: string;
  dex: KaminoClmmDex;
  /** Token A leg of the strategy as held by the user's share. */
  tokenA: KaminoLegAmount;
  /** Token B leg of the strategy as held by the user's share. */
  tokenB: KaminoLegAmount;
  /** Concentrated-liquidity range. Null when SDK couldn't compute it
   *  (e.g. uninitialised strategy, RPC error). */
  range: {
    lower: number;
    upper: number;
    current: number;
    inRange: boolean;
  } | null;
}

/**
 * Standalone Kamino farm position (KMNO Staking, JLP boost farm, etc).
 *
 * "Standalone" means the farm is NOT tied to a kvault share or kliquidity
 * strategy — the staked token is a real fungible asset (KMNO, JLP, …) that
 * the user explicitly chose to lock. Auto-farms attached to a kvault are
 * already represented by the matching `kvault` position and are excluded
 * here to avoid double-counting.
 */
export interface KaminoFarmStakePosition extends KaminoPositionBase {
  kind: 'farm_stake';
  /** Farm state account (e.g. KMNO staking farm). Stable per-farm key. */
  farmAddress: string;
  /** Per-user state PDA for this farm. Stable per (user, farm, userId). */
  userStateAddress: string;
  /** The token being staked. KMNO mint for the KMNO Staking farm. */
  stakedMint: string;
  /** Decimals of the staked token, looked up from the farm state itself. */
  stakedDecimals: number;
  /**
   * Active staked amount in native units (decimals applied) as a JS string.
   * `pendingDeposit` is included here when present — both contribute to the
   * user's balance from the wallet-owner POV.
   */
  stakedAmount: string;
  /**
   * Cumulated pending rewards across all reward slots in native units of
   * the *staked* token, only when the reward token equals the staked token
   * (typical KMNO Staking shape: stake KMNO, earn KMNO). Null otherwise —
   * cross-token rewards are surfaced separately in `rewards` for display
   * but NOT folded into the underlying-mint balance.
   */
  selfRewards: string | null;
  /** Pending rewards keyed by reward mint, native units. */
  rewards: Array<{ mint: string; amount: string }>;
  /** Lockup expiry unix-seconds. Null when farm has no lockup. */
  lockEndsAt: number | null;
  /**
   * Annualised farm yield, as a decimal ratio. Always null in v1.
   *
   * TODO: populate via farms-sdk `Farms.calculateFarmIncentivesApy`. That
   * call needs USD prices for both the staked token AND every reward token
   * (passed as a `getPriceByTokenMintDecimal` callback). We don't have a
   * cheap way to feed those without adding HTTP roundtrips per farm —
   * the existing `adapters/prices.fetchCurrent` is mint-batched but lives
   * outside this adapter and would couple the per-wallet 60s cache to the
   * 5-min DefiLlama TTL. Plumb price-injection through `KaminoSdkModules`
   * (or a new optional callback on `KaminoClientOptions`) when we surface
   * farm APY for real.
   */
  apy: number | null;
}

export type KaminoPosition =
  | KaminoLendPosition
  | KaminoVaultPosition
  | KaminoClmmPosition
  | KaminoFarmStakePosition;
