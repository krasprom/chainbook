import { ANCHOR_SLACK_LAMPORTS, LEAF_SCAN_COST_CREDITS, PROBE_BUDGET_CREDITS, PROBE_COST_CREDITS, PROBE_LEAF_SLOTS, VOTE_FEE_LAMPORTS_PER_SLOT } from './constants.js';

/** Balance of the identity at the END of `slot`. */
export interface ProbeAnchor {
  slot: number;
  balance: bigint;
}

export interface ProbeSearchDeps {
  /** First tx touching the identity at or after `slot`, as the anchor (tx.slot − 1, preBalance); null = none. */
  anchorAt(slot: number): Promise<ProbeAnchor | null>;
  /** Net lamports of non-synthetic SOL rows the ledger already holds with slot in [fromSlot, toSlot]. */
  knownNet(fromSlot: number, toSlot: number): Promise<bigint>;
  /** Scan + ingest every non-vote tx of the slot range. */
  scan(fromSlot: number, toSlot: number): Promise<void>;
}

export interface ProbeSearchInput {
  start: ProbeAnchor;
  end: ProbeAnchor;
  blockRewards: bigint;
  budgetCredits?: number;
  leafSlots?: number;
}

export interface ProbeSearchResult {
  probes: number;
  leaves: number;
  creditsSpent: number;
  exhausted: boolean;
}

/**
 * Between two anchors the identity may only lose vote fees and gain (at most the epoch's) block rewards; the rest is a transfer.
 * `blockRewards` is the stats figure: an understated one flags reward-only windows and costs probes, never correctness.
 */
export function isCleanWindow(a: ProbeAnchor, b: ProbeAnchor, known: bigint, blockRewards: bigint, slack: bigint = ANCHOR_SLACK_LAMPORTS): boolean {
  const delta = b.balance - a.balance - known;
  const maxDrain = BigInt(b.slot - a.slot) * VOTE_FEE_LAMPORTS_PER_SLOT + slack;
  return delta >= -maxDrain && delta <= blockRewards + slack;
}

/** The root is a jump by definition (the caller saw the residual); the corridor applies to children only. */
export async function probeSearch(input: ProbeSearchInput, deps: ProbeSearchDeps): Promise<ProbeSearchResult> {
  const budget = input.budgetCredits ?? PROBE_BUDGET_CREDITS;
  const leafSlots = input.leafSlots ?? PROBE_LEAF_SLOTS;
  const r: ProbeSearchResult = { probes: 0, leaves: 0, creditsSpent: 0, exhausted: false };

  const spend = (cost: number): boolean => {
    if (r.exhausted || r.creditsSpent + cost > budget) {
      r.exhausted = true;
      return false;
    }
    r.creditsSpent += cost;
    return true;
  };

  const search = async (a: ProbeAnchor, b: ProbeAnchor, root: boolean): Promise<void> => {
    if (r.exhausted) return;
    if (!root && isCleanWindow(a, b, await deps.knownNet(a.slot + 1, b.slot), input.blockRewards)) return;
    if (b.slot - a.slot <= leafSlots) {
      if (!spend(LEAF_SCAN_COST_CREDITS)) return;
      r.leaves++;
      await deps.scan(a.slot + 1, b.slot);
      return;
    }
    if (!spend(PROBE_COST_CREDITS)) return;
    r.probes++;
    const mid = a.slot + Math.floor((b.slot - a.slot) / 2);
    let m = await deps.anchorAt(mid);
    // No tx touching the identity in [mid, b.slot]: the balance there moved by block rewards only, so b's balance anchors the midpoint.
    if (!m || m.slot >= b.slot) m = { slot: mid - 1, balance: b.balance };
    await search(a, m, false);
    await search(m, b, false);
  };

  // No identity tx inside the epoch (first === last anchor): nothing to split and an inverted scan range.
  if (input.end.slot <= input.start.slot) return r;
  await search(input.start, input.end, true);
  return r;
}
