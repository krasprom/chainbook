import { describe, it, expect } from 'vitest';
import { isCleanWindow, probeSearch, type ProbeAnchor, type ProbeSearchDeps } from '../src/modules/validators/probe-search.js';

const SOL = 1_000_000_000n;
const START = 1000;
const WIDTH = 4096;
const END = START + WIDTH;
const LEAF = 8;
const REWARDS = 1n * SOL;

type Point = [slot: number, balance: bigint];

/** Step function: balance at the end of `slot` is the value of the last point at or before it. */
function series(points: Point[]): (slot: number) => bigint {
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  return (slot) => {
    let v = sorted[0]![1];
    for (const [s, b] of sorted) if (s <= slot) v = b;
    return v;
  };
}

function fakeDeps(o: { balanceAt: (slot: number) => bigint; known?: Point[]; silentFrom?: number }) {
  const scanned: Array<[number, number]> = [];
  let probes = 0;
  const deps: ProbeSearchDeps = {
    anchorAt: async (slot) => {
      probes++;
      if (o.silentFrom != null && slot >= o.silentFrom) return null;
      return { slot, balance: o.balanceAt(slot) };
    },
    knownNet: async (from, to) => (o.known ?? []).filter(([s]) => s >= from && s <= to).reduce((acc, [, v]) => acc + v, 0n),
    scan: async (from, to) => { scanned.push([from, to]); },
  };
  return { deps, scanned, probeCount: () => probes };
}

function run(balanceAt: (slot: number) => bigint, extra: { known?: Point[]; silentFrom?: number; budgetCredits?: number } = {}) {
  const f = fakeDeps({ balanceAt, known: extra.known, silentFrom: extra.silentFrom });
  const start: ProbeAnchor = { slot: START, balance: balanceAt(START) };
  const end: ProbeAnchor = { slot: END, balance: balanceAt(END) };
  const result = probeSearch({ start, end, blockRewards: REWARDS, leafSlots: LEAF, budgetCredits: extra.budgetCredits }, f.deps);
  return { ...f, result };
}

describe('isCleanWindow', () => {
  const a: ProbeAnchor = { slot: 1000, balance: 10n * SOL };
  it('accepts vote-fee drain and up to the epoch block rewards', () => {
    expect(isCleanWindow(a, { slot: 1100, balance: 10n * SOL - 5_000n * 100n }, 0n, REWARDS)).toBe(true);
    expect(isCleanWindow(a, { slot: 1100, balance: 10n * SOL + REWARDS }, 0n, REWARDS)).toBe(true);
  });
  it('flags a transfer out beyond the drain and a transfer in beyond the rewards', () => {
    expect(isCleanWindow(a, { slot: 1100, balance: 8n * SOL }, 0n, REWARDS)).toBe(false);
    expect(isCleanWindow(a, { slot: 1100, balance: 10n * SOL + REWARDS + SOL / 2n }, 0n, REWARDS)).toBe(false);
  });
  it('subtracts known rows before judging', () => {
    expect(isCleanWindow(a, { slot: 1100, balance: 8n * SOL }, -2n * SOL, REWARDS)).toBe(true);
  });
});

describe('probeSearch', () => {
  it('locates one transfer out in a leaf of ≤ leafSlots and scans only that leaf', async () => {
    const { result, scanned, probeCount } = run(series([[START, 10n * SOL], [2500, 7n * SOL]]));
    const r = await result;
    expect(scanned).toHaveLength(1);
    const [from, to] = scanned[0]!;
    expect(from).toBeLessThanOrEqual(2500);
    expect(to).toBeGreaterThanOrEqual(2500);
    expect(to - from).toBeLessThan(LEAF);
    expect(probeCount()).toBeLessThanOrEqual(9);
    expect(r.leaves).toBe(1);
    expect(r.exhausted).toBe(false);
  });

  it('locates two transfers in different halves', async () => {
    const { result, scanned, probeCount } = run(series([[START, 10n * SOL], [1500, 7n * SOL], [4000, 12n * SOL]]));
    await result;
    expect(scanned).toHaveLength(2);
    expect(scanned.some(([f, t]) => f <= 1500 && 1500 <= t)).toBe(true);
    expect(scanned.some(([f, t]) => f <= 4000 && 4000 <= t)).toBe(true);
    expect(probeCount()).toBeLessThanOrEqual(18);
  });

  it('descends only into the branch of the unknown transfer when a known row explains the other', async () => {
    const { result, scanned } = run(series([[START, 10n * SOL], [1500, 7n * SOL], [4000, 5n * SOL]]), { known: [[1500, -3n * SOL]] });
    await result;
    expect(scanned).toHaveLength(1);
    expect(scanned[0]![0]).toBeLessThanOrEqual(4000);
    expect(scanned[0]![1]).toBeGreaterThanOrEqual(4000);
  });

  it('synthesizes the midpoint anchor when the second half has no tx and never scans a wide window', async () => {
    const { result, scanned } = run(series([[START, 10n * SOL], [1200, 7n * SOL]]), { silentFrom: 3048 });
    const r = await result;
    expect(scanned.length).toBeGreaterThanOrEqual(1);
    expect(scanned.every(([f, t]) => t - f < LEAF)).toBe(true);
    expect(scanned.some(([f, t]) => f <= 1200 && 1200 <= t)).toBe(true);
    expect(r.exhausted).toBe(false);
  });

  it('stops before a probe it cannot afford', async () => {
    const { result, scanned } = run(series([[START, 10n * SOL], [2500, 7n * SOL]]), { budgetCredits: 25 });
    const r = await result;
    expect(r.probes).toBe(2);
    expect(scanned).toHaveLength(0);
    expect(r.exhausted).toBe(true);
  });

  it('stops before a leaf scan it cannot afford', async () => {
    // depth to a leaf: 4096 → 8 slots = 9 halvings = 90 credits; one short of the 100-credit leaf
    const { result, scanned } = run(series([[START, 10n * SOL], [2500, 7n * SOL]]), { budgetCredits: 90 + 100 - 1 });
    const r = await result;
    expect(scanned).toHaveLength(0);
    expect(r.exhausted).toBe(true);
    expect(r.probes).toBe(9);
  });

  it('never hands a window wider than leafSlots to scan', async () => {
    const { result, scanned } = run(series([[START, 10n * SOL], [2500, 7n * SOL], [2600, 4n * SOL], [3900, 20n * SOL]]));
    await result;
    expect(scanned.length).toBeGreaterThan(0);
    expect(scanned.every(([f, t]) => t - f < LEAF)).toBe(true);
  });

  it('a zero-width root (no identity tx in the epoch) spends nothing and scans nothing', async () => {
    const f = fakeDeps({ balanceAt: () => 10n * SOL });
    const r = await probeSearch({ start: { slot: START, balance: 10n * SOL }, end: { slot: START, balance: 8n * SOL }, blockRewards: REWARDS, leafSlots: LEAF }, f.deps);
    expect(f.scanned).toEqual([]);
    expect(r).toEqual({ probes: 0, leaves: 0, creditsSpent: 0, exhausted: false });
  });

  it('reports creditsSpent = 10×probes + 100×leaves', async () => {
    const { result } = run(series([[START, 10n * SOL], [1500, 7n * SOL], [4000, 12n * SOL]]));
    const r = await result;
    expect(r.creditsSpent).toBe(10 * r.probes + 100 * r.leaves);
    expect(r.leaves).toBe(2);
  });
});
