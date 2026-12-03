import { ANCHOR_SLACK_LAMPORTS, RECONCILE_TOLERANCE_LAMPORTS, STATS_FEE_TOLERANCE_PCT, VOTE_FEE_LAMPORTS_PER_SLOT } from './constants.js';
import { absBig } from './epoch-math.js';

export interface BalanceAnchor {
  slot: number;
  /** Balance at the end of `slot` (block-reward postBalance, or a tx preBalance). */
  balance: bigint;
  /** Block reward credited in `slot` (0 for non-leader anchors). */
  reward: bigint;
}

export interface JumpInterval {
  fromSlot: number;
  toSlot: number;
  unexplained: bigint;
}

/** One anchor per slot, sorted; two anchors on a slot would yield an inverted (from > to) interval. */
export function dedupeAnchors(anchors: BalanceAnchor[]): BalanceAnchor[] {
  const bySlot = new Map<number, BalanceAnchor>();
  for (const a of anchors) {
    const prev = bySlot.get(a.slot);
    // The block-reward anchor carries the reward the interval math must subtract.
    if (!prev || (prev.reward === 0n && a.reward !== 0n)) bySlot.set(a.slot, a);
  }
  return [...bySlot.values()].sort((a, b) => a.slot - b.slot);
}

/** Between anchors the identity may only lose vote fees; anything else hides a real transfer. */
export function findJumpIntervals(anchors: BalanceAnchor[], slack: bigint = ANCHOR_SLACK_LAMPORTS): JumpInterval[] {
  const sorted = [...anchors].sort((a, b) => a.slot - b.slot);
  const out: JumpInterval[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const delta = b.balance - b.reward - a.balance;
    const maxDrain = BigInt(b.slot - a.slot) * VOTE_FEE_LAMPORTS_PER_SLOT + slack;
    if (delta > slack || delta < -maxDrain) out.push({ fromSlot: a.slot + 1, toSlot: b.slot, unexplained: delta });
  }
  return out;
}

/**
 * A fee from a stats source (SVT/Trillium) is an estimate: residuals within ±5% of it are its noise, not a transfer
 * (165 such epochs on the reference validator net to +2.5 SOL over 412 SOL of fees). The RPC epoch has exact data.
 */
export function residualTolerance(i: { voteCost: bigint; statsSourced?: boolean }): bigint {
  const relative = i.statsSourced && i.voteCost > 0n ? (i.voteCost * STATS_FEE_TOLERANCE_PCT) / 100n : 0n;
  return relative > RECONCILE_TOLERANCE_LAMPORTS ? relative : RECONCILE_TOLERANCE_LAMPORTS;
}

/**
 * Balance identity: ΔB = blockRewards − voteFees + transfers + unreconciled.
 * A tolerance-size residual is folded into vote fees (keeps the balance exact);
 * vote fees are clamped to [0, slots × 5000] and the excess moves to unreconciled.
 */
export function settleVoteCost(i: { voteCost: bigint; residual: bigint; slotsInEpoch: number; statsSourced?: boolean }): {
  voteFees: bigint;
  unreconciled: bigint;
  /** Tolerance-size positive residual the fees could not absorb (they are zero since Alpenglow): leader income the source missed. */
  blockRewardFold: bigint;
} {
  let voteFees = i.voteCost;
  let unreconciled = i.residual;
  const tolerance = residualTolerance(i);
  if (unreconciled !== 0n && absBig(unreconciled) <= tolerance) {
    voteFees -= unreconciled;
    unreconciled = 0n;
  }
  const bound = BigInt(i.slotsInEpoch) * VOTE_FEE_LAMPORTS_PER_SLOT;
  const clamped = voteFees < 0n ? 0n : voteFees > bound ? bound : voteFees;
  unreconciled += clamped - voteFees;
  let blockRewardFold = 0n;
  if (unreconciled > 0n && unreconciled <= tolerance) {
    blockRewardFold = unreconciled;
    unreconciled = 0n;
  }
  return { voteFees: clamped, unreconciled, blockRewardFold };
}
