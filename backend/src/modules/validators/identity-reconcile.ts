import type { transfers, Wallet } from '../../db/schema.js';
import { blockTimeNear } from './block-time.js';
import { SLOTS_PER_EPOCH, SVT_FIRST_EPOCH } from './constants.js';
import { absBig, epochEndSlot, epochStartSlot } from './epoch-math.js';
import { ingestForBundle } from './ingest.js';
import { probeSearch } from './probe-search.js';
import { dedupeAnchors, findJumpIntervals, residualTolerance, settleVoteCost, type BalanceAnchor } from './reconcile.js';
import { windowNet, type ValidatorBundle } from './repo.js';
import { buildSyntheticRow } from './synthetic-rows.js';
import type { TrilliumRow } from './trillium.js';
import type { ValidatorSyncDeps } from './validator-sync.js';

/** The last closed epoch has no closing anchor yet: the identity's first tx of the next epoch has not happened. Not a failure. */
export class AnchorPendingError extends Error {}

export interface IdentityEpochResult {
  /** False = terminal partial (no data source for the identity this epoch). */
  complete: boolean;
  inserted: number;
  blockRewards: bigint | null;
  voteFees: bigint | null;
  unreconciled: bigint | null;
  balanceStart: bigint | null;
  balanceEnd: bigint | null;
  blockTime: number | null;
  rows: (price: (ts: number) => number | null) => Array<typeof transfers.$inferInsert | null>;
}

const EMPTY: IdentityEpochResult = {
  complete: false, inserted: 0, blockRewards: null, voteFees: null, unreconciled: null,
  balanceStart: null, balanceEnd: null, blockTime: null, rows: () => [],
};

const LEADER_PAGE = 5_000;
const BLOCK_CONCURRENCY = 10;

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        // The epoch fails anyway: stop spending credits on the remaining items.
        failed = true;
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Scan `wallet`'s slot window, ingest every non-vote tx into both bundle wallets; returns rows inserted and the scanned wallet's summed lamport delta. */
export async function rescanWindow(
  userId: string,
  b: ValidatorBundle,
  wallet: Wallet,
  fromSlot: number,
  toSlot: number,
  deps: ValidatorSyncDeps,
): Promise<{ inserted: number; deltaSum: bigint }> {
  const sigs: string[] = [];
  let deltaSum = 0n;
  for await (const t of deps.rpc.scanAddressTxs(wallet.address, fromSlot, toSlot)) {
    deltaSum += t.delta;
    if (!t.isVote && t.signature) sigs.push(t.signature);
  }
  let inserted = 0;
  for (let i = 0; i < sigs.length; i += 100) {
    const txs = await deps.getTransactionsBatch(sigs.slice(i, i + 100));
    inserted += await ingestForBundle(userId, b, txs);
  }
  return { inserted, deltaSum };
}

async function leaderAnchors(identity: string, epoch: number, deps: ValidatorSyncDeps): Promise<{ anchors: BalanceAnchor[]; blockRewards: bigint }> {
  const start = epochStartSlot(epoch);
  const end = epochEndSlot(epoch);
  const slots: number[] = [];
  for (let s = start; s <= end; s += LEADER_PAGE) {
    const leaders = await deps.rpc.getSlotLeaders(s, Math.min(LEADER_PAGE, end - s + 1));
    leaders.forEach((l, i) => { if (l === identity) slots.push(s + i); });
  }
  const rewards = await mapLimit(slots, BLOCK_CONCURRENCY, (slot) => deps.rpc.getBlockReward(slot, identity));
  const anchors: BalanceAnchor[] = [];
  let blockRewards = 0n;
  rewards.forEach((r, i) => {
    if (!r) return;
    blockRewards += r.lamports;
    anchors.push({ slot: slots[i]!, balance: r.postBalance, reward: r.lamports });
  });
  return { anchors, blockRewards };
}

export async function identityEpoch(
  userId: string,
  b: ValidatorBundle,
  epoch: number,
  ctx: { isLastClosed: boolean; stats: TrilliumRow | null },
  deps: ValidatorSyncDeps,
): Promise<IdentityEpochResult> {
  const identity = b.identity.address;
  // Amendment 10: before Trillium coverage there is nothing to reconcile against.
  if (epoch < SVT_FIRST_EPOCH || (!ctx.isLastClosed && !ctx.stats)) return EMPTY;

  const start = epochStartSlot(epoch);
  const next = epochStartSlot(epoch + 1);
  const first = await deps.rpc.getFirstTxAtOrAfter(identity, start);
  const last = await deps.rpc.getFirstTxAtOrAfter(identity, next);
  if (!first || !last) {
    // The last closed epoch must settle later, not be dropped as partial. Since Alpenglow the identity sends no vote
    // txs, so its first tx of the next epoch (the closing anchor) routinely lags the boundary by hours.
    if (ctx.isLastClosed) throw new AnchorPendingError(`identity balance anchor not available for epoch ${epoch}`);
    return EMPTY;
  }
  // Resolved before any scan or write: a missing time fails the epoch instead of misdating its rows.
  const blockTime = await blockTimeNear(deps.rpc, next);

  let inserted = 0;
  let blockRewards: bigint;
  let voteCost: bigint | null;
  let scanShortfall = 0n;
  let balanceStart = first.preBalance;
  if (ctx.isLastClosed) {
    const la = await leaderAnchors(identity, epoch, deps);
    blockRewards = la.blockRewards;
    // Rewards of leader slots before the first tx are already inside its preBalance.
    for (const a of la.anchors) if (a.slot < first.slot) balanceStart -= a.reward;
    const anchors = dedupeAnchors([
      { slot: first.slot - 1, balance: first.preBalance, reward: 0n },
      ...la.anchors,
      { slot: last.slot - 1, balance: last.preBalance, reward: 0n },
    ]);
    for (const j of findJumpIntervals(anchors)) {
      const scan = await rescanWindow(userId, b, b.identity, j.fromSlot, j.toSlot, deps);
      inserted += scan.inserted;
      // Whatever the scan cannot account for in a jump must not be absorbed into vote fees.
      scanShortfall += j.unexplained - scan.deltaSum;
    }
    voteCost = null;
  } else {
    blockRewards = ctx.stats!.blockRewardLamports;
    voteCost = ctx.stats!.voteCostLamports;
    if (voteCost != null) {
      const known = await windowNet(b.identity.id, start, next - 1);
      const residual = last.preBalance - balanceStart - blockRewards + voteCost - known;
      // Amendment 18: a residual past the fold tolerance is a real transfer somewhere in the epoch; find it before settling.
      if (absBig(residual) > residualTolerance({ voteCost, statsSourced: true })) {
        try {
          const r = await probeSearch(
            { start: { slot: first.slot - 1, balance: first.preBalance }, end: { slot: last.slot - 1, balance: last.preBalance }, blockRewards },
            {
              anchorAt: async (s) => {
                const t = await deps.rpc.getFirstTxAtOrAfter(identity, s);
                return t ? { slot: t.slot - 1, balance: t.preBalance } : null;
              },
              knownNet: (f, t) => windowNet(b.identity.id, f, t),
              scan: async (f, t) => { inserted += (await rescanWindow(userId, b, b.identity, f, t, deps)).inserted; },
            },
          );
          console.info(`[validators] probe search epoch ${epoch} ${identity}: ${r.probes} probes, ${r.leaves} leaves, ${r.creditsSpent} credits${r.exhausted ? ', budget exhausted' : ''}`);
        } catch (err) {
          // Rows ingested before the failure persist; the next sync re-runs the search with them subtracted.
          console.warn(`[validators] probe search epoch ${epoch} ${identity} failed after ${inserted} rows: ${err instanceof Error ? err.message : String(err)}`);
          throw err;
        }
      }
    }
  }

  // The row window ends at next − 1 while ΔB runs to last.slot − 1, yet the two agree: `last` is the first tx touching the
  // identity at or after `next`, so no identity tx (hence no row) can sit in [next, last.slot − 1]. Verified on mainnet 2026-10-24.
  const realNet = await windowNet(b.identity.id, start, next - 1);
  const deltaB = last.preBalance - balanceStart;
  // Unknown vote cost (RPC epoch / Trillium null): what the scans explain is real, the rest of the drain is vote fees.
  const cost = voteCost ?? blockRewards + realNet - deltaB + scanShortfall;
  const residual = voteCost == null ? scanShortfall : deltaB - blockRewards + voteCost - realNet;
  const { voteFees, unreconciled, blockRewardFold } = settleVoteCost({ voteCost: cost, residual, slotsInEpoch: SLOTS_PER_EPOCH, statsSourced: voteCost != null });
  blockRewards += blockRewardFold;

  const common = { userId, walletId: b.identity.id, walletAddress: identity, blockchain: b.identity.blockchain, epoch, slot: next - 1, blockTime: new Date(blockTime * 1000) };
  return {
    complete: true,
    inserted,
    blockRewards,
    voteFees,
    unreconciled,
    balanceStart,
    balanceEnd: last.preBalance,
    blockTime,
    rows: (price) => {
      const p = price(blockTime);
      return [
        buildSyntheticRow({ ...common, type: 'BLOCK_REWARD', lamports: blockRewards, priceUsd: p }),
        buildSyntheticRow({ ...common, type: 'VOTE_FEES', lamports: -voteFees, priceUsd: p }),
        buildSyntheticRow({ ...common, type: 'VALIDATOR_UNRECONCILED', lamports: unreconciled, priceUsd: p }),
      ];
    },
  };
}
