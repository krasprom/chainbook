/**
 * Public types for the Meteora adapter.
 *
 * Meteora's product surface is heterogeneous (DLMM concentrated bins, DAMM v2
 * concentrated AMM, Stake-for-fee escrows). Positions are exposed as a
 * discriminated union keyed on `kind`. Callers should pattern-match on
 * `kind` to access kind-specific fields safely.
 *
 * Live-only — none of these are persisted; we recompute on demand and cache
 * for 60s per wallet inside the adapter (mirrors the Kamino adapter).
 */

export type MeteoraPositionKind =
  | 'dlmm'
  | 'damm_v2'
  | 'm3m3_stake';

export interface MeteoraPositionBase {
  kind: MeteoraPositionKind;
  /** Stable identifier for this position — DLMM position PDA, DAMM v2
   *  position address, or stake-escrow PDA. Used as a React-style key. */
  positionId: string;
  ownerAddress: string;
  /** Net USD value of this position. May be 0 when the adapter could not
   *  price the underlyings; the dashboard tops up DefiLlama prices for any
   *  unpriced underlying mints before folding into Holdings. */
  valueUsd: number;
  protocol: 'meteora';
  fetchedAt: string;
}

export interface MeteoraLegAmount {
  mint: string;
  /** Native units (decimals already applied), as a JS string. */
  amount: string;
  usd: number;
}

/**
 * DLMM (Dynamic Liquidity Market Maker) per-pool position.
 *
 * The user's actual DLMM positions are PDAs per (lbPair, owner, slot). The
 * SDK's `getAllLbPairPositionsByUser` returns them grouped by lbPair; we
 * collapse all of a user's positions in the same pool into a single row
 * (summing tokenX/tokenY across positions) so Holdings sees one entry per
 * pair rather than one entry per re-balance event.
 */
export interface MeteoraDlmmPosition extends MeteoraPositionBase {
  kind: 'dlmm';
  /** lbPair address — stable per pool. */
  lbPair: string;
  /** All position PDAs aggregated into this row (typical: 1; users with
   *  multiple bin ranges in the same pool will have several). */
  positionAddresses: string[];
  tokenX: MeteoraLegAmount;
  tokenY: MeteoraLegAmount;
  /** Bin range. Aggregated across positions: lower = MIN, upper = MAX.
   *  null when only the active-bin index was available. */
  range: {
    lowerBinId: number;
    upperBinId: number;
    activeBinId: number;
    /** True when the active bin sits inside [lowerBinId, upperBinId]. */
    inRange: boolean;
  } | null;
  /** Unclaimed fees (lifetime − claimed), per side, native units. Surfaced
   *  for UI display but NOT folded into the main amounts so we don't
   *  double-count when the user later claims. */
  fees: { x: string; y: string };
}

/**
 * DAMM v2 (cp-amm) concentrated-liquidity position.
 *
 * Each DAMM v2 position is an NFT-backed account. `getPositionsByUser`
 * returns one entry per NFT held by the wallet. We resolve token amounts
 * via the SDK's `getWithdrawQuote` against the position's full liquidity —
 * this is the redeemable-now amount the user would receive on close.
 */
export interface MeteoraDammV2Position extends MeteoraPositionBase {
  kind: 'damm_v2';
  pool: string;
  positionAddress: string;
  positionNftAccount: string;
  tokenA: MeteoraLegAmount;
  tokenB: MeteoraLegAmount;
}

/**
 * Stake-for-fee (m3m3) escrow.
 *
 * Users stake a token (the "stake mint" of a fee-vault) to earn a share of
 * the swap fees of that vault. Position is a single staked-amount + a list
 * of unclaimed fee tokens. We surface staked amount as the underlying
 * fold-target and the fees as informational rewards (not folded, mirrors
 * Kamino farm-stake's `rewards`).
 */
export interface MeteoraM3m3Position extends MeteoraPositionBase {
  kind: 'm3m3_stake';
  /** Fee-vault address. Stable per (token, market). */
  vaultAddress: string;
  /** stakeEscrow PDA owned by the user. */
  stakeEscrowAddress: string;
  /** The token being staked. */
  stakedMint: string;
  stakedDecimals: number;
  /** Native units (decimals applied) as a JS string. */
  stakedAmount: string;
  /** Unclaimed fee balances keyed by reward mint, native units. */
  rewards: Array<{ mint: string; amount: string }>;
}

export type MeteoraPosition =
  | MeteoraDlmmPosition
  | MeteoraDammV2Position
  | MeteoraM3m3Position;
