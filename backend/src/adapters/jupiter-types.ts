/**
 * Public types for the Jupiter adapter.
 *
 * Jupiter is fundamentally a swap aggregator, but several of its products
 * produce on-chain stateful positions that hold user balance off-wallet
 * (so Helius `/balances` doesn't see them) or carry net USD exposure:
 *
 *   - perps      — open perpetual positions (long / short SOL/ETH/BTC backed
 *                  by JLP). Carry size, collateral, leverage, unrealised PnL.
 *   - limit_order — open limit orders escrow the user's input token in a
 *                  per-order PDA; effectively "locked balance off-wallet".
 *   - dca        — recurring buys; remaining input balance lives in a
 *                  per-DCA PDA owned by the program.
 *
 * Out of scope for v1: Value-Averaging (VA) — same shape as DCA but no
 * up-to-date user-discovery method exists in the public SDK; Jupiter Lend
 * (Earn) — newer, low-traction surface; JLP raw token holdings — already
 * surfaced by Helius `/balances` enrichment.
 *
 * Live-only — none of these are persisted; we recompute on demand and cache
 * for 60s per wallet inside the adapter (mirrors the Kamino + Meteora
 * adapters).
 */

export type JupiterPositionKind =
  | 'perp_long'
  | 'perp_short'
  | 'limit_order'
  | 'dca';

export interface JupiterPositionBase {
  kind: JupiterPositionKind;
  /** Stable identifier — perp position PDA, limit-order account address, or
   *  DCA account PDA. Used as a React-style key on the frontend. */
  positionId: string;
  ownerAddress: string;
  /** Net USD value of this position. For perps this is the position's
   *  notional × current side — the dashboard tops this up via DefiLlama
   *  if the adapter could not price the underlying. For limit_order /
   *  dca this is the remaining input balance × USD price (stables pinned
   *  to $1 by the adapter). */
  valueUsd: number;
  protocol: 'jupiter';
  fetchedAt: string;
}

/**
 * Jupiter Perpetuals position (`PERPETUALS_PROGRAM = PERP*`).
 *
 * One row per open position PDA. Each row carries:
 *   - sideMint   — the token being long'd / short'd (SOL, BTC, ETH on
 *                  mainnet; backed by JLP collateral pool).
 *   - side       — 'long' | 'short'. Encoded in `kind` too (perp_long /
 *                  perp_short) so frontend can dispatch without inspecting
 *                  string fields.
 *   - sizeUsd    — current notional size in USD (open-price × tokens).
 *   - collateralUsd — collateral USD value backing the position.
 *   - pnlUsd     — unrealised PnL (positive = winning, negative = losing).
 *   - leverage   — sizeUsd / collateralUsd, derived for convenience.
 *
 * `valueUsd` is the *signed* position notional (long = +sizeUsd, short =
 * −sizeUsd) so `getNetUsd` cleanly nets out delta-hedged accounts.
 * Collateral USD is reported separately rather than folded — for
 * accounting it's already represented by JLP balance held in the user's
 * wallet (which Helius surfaces). Folding collateral here would
 * double-count.
 */
export interface JupiterPerpPosition extends JupiterPositionBase {
  kind: 'perp_long' | 'perp_short';
  /** Stable on-chain account; useful for Solscan deep-links. */
  positionAddress: string;
  /** Side mint (SOL / BTC / ETH on mainnet). */
  sideMint: string;
  side: 'long' | 'short';
  /** Notional position size in USD (always positive — sign lives on `kind`). */
  sizeUsd: number;
  /** Collateral USD backing the position. */
  collateralUsd: number;
  /** Unrealised PnL in USD (positive = profit). */
  pnlUsd: number;
  /** sizeUsd / collateralUsd. Null when collateral is 0 (closing / dust). */
  leverage: number | null;
  /** Liquidation price in USD per side-token. Null when unavailable. */
  liquidationPrice: number | null;
  /** Open-price snapshotted at position creation, USD per side-token.
   *  Useful for the UI to show entry-vs-current. Null when missing. */
  openPrice: number | null;
}

/**
 * Open Jupiter Limit Order (`j1o2qRpjcyUwEvwtcfhEQefh773ZgjxcVRry7LDqg5X`).
 *
 * The `makingAmount` of input token is escrowed in the order PDA — so it's
 * "locked balance off-wallet" that Holdings would otherwise miss. We
 * surface the input mint as the underlying so the user sees their pending
 * sell-side capital in the right Holding row.
 */
export interface JupiterLimitOrderPosition extends JupiterPositionBase {
  kind: 'limit_order';
  /** Order account PDA (Anchor). */
  orderAddress: string;
  /** Input mint — what the user is selling. Folded into Holdings. */
  inputMint: string;
  /** Decimals of the input mint, looked up from the SPL Mint account. */
  inputDecimals: number;
  /** Output mint — what the user wants to receive at fill time. */
  outputMint: string;
  /** Decimals of the output mint, looked up from the SPL Mint account. */
  outputDecimals: number;
  /** Remaining input native-units (decimals applied), as a JS string. */
  inputAmount: string;
  /** Remaining target output native-units (decimals applied), as a JS string. */
  outputAmount: string;
  /** Limit price = outputAmount / inputAmount (display-only, not folded). */
  limitPrice: number | null;
  /** Order expiry as unix-seconds. Null when no expiry was set. */
  expiredAt: number | null;
}

/**
 * Open Jupiter DCA position (`DCA265Vj8a9CEuX1eb1LWRnDT7uK6q1xMipnNyatn23M`).
 *
 * Like limit orders, the unspent portion of `inDeposited − inUsed − inWithdrawn`
 * is escrowed in the DCA PDA. We fold the remaining input into the
 * matching Holding row.
 */
export interface JupiterDcaPosition extends JupiterPositionBase {
  kind: 'dca';
  /** DCA account PDA (Anchor). */
  dcaAddress: string;
  inputMint: string;
  inputDecimals: number;
  outputMint: string;
  outputDecimals: number;
  /** Remaining input native-units (decimals applied) currently locked. */
  inputAmount: string;
  /** Cumulative output already received, native-units. Display-only. */
  outputReceived: string;
  /** Per-cycle input native amount. Display-only. */
  inAmountPerCycle: string;
  /** Cycle frequency in seconds. */
  cycleFrequencySeconds: number;
  /** Unix-seconds of next scheduled fill. Null when paused. */
  nextCycleAt: number | null;
  /** Created-at unix-seconds. Null when missing. */
  createdAt: number | null;
}

export type JupiterPosition =
  | JupiterPerpPosition
  | JupiterLimitOrderPosition
  | JupiterDcaPosition;
