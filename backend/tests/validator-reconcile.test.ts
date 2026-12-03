import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, transfers } from '../src/db/schema.js';
import { identityEpoch } from '../src/modules/validators/identity-reconcile.js';
import { dedupeAnchors } from '../src/modules/validators/reconcile.js';
import { loadBundle } from '../src/modules/validators/repo.js';
import type { ValidatorRpc, ScannedTx } from '../src/modules/validators/rpc.js';
import type { ValidatorSyncDeps } from '../src/modules/validators/validator-sync.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
const COLD = 'EG2ziPBR4uc9MzCLxBmnrE7cozKZV8DTvVSxPWXiQ8vh';
const E = 1000;
const S = E * 432_000;
const NEXT = (E + 1) * 432_000;

function rpcWith(over: Partial<ValidatorRpc>): ValidatorRpc {
  return {
    getEpochInfo: async () => ({ epoch: E + 1, absoluteSlot: (E + 1) * 432_000 }),
    getInflationReward: async () => null,
    getSlotLeaders: async () => [],
    getBlockReward: async () => null,
    getBlockTime: async () => 1_800_000_000,
    getFirstTxAtOrAfter: async () => null,
    scanAddressTxs: async function* () {},
    getSignatures: async () => [],
    ...over,
  };
}

function withdrawTx(slot: number, amount = 2_000_000_000): EnhancedTransaction {
  return {
    description: '', type: 'TRANSFER', source: 'SYSTEM_PROGRAM', fee: 5000, feePayer: IDENT, signature: 'xferSig', slot, timestamp: 1_800_000_000,
    nativeTransfers: [{ fromUserAccount: IDENT, toUserAccount: COLD, amount }],
    tokenTransfers: [], accountData: [], transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;
}

let userId = '';
let validatorId = '';
beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'r@x.io' }).returning();
  userId = u!.id;
  const [v] = await db.insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'Val' }).returning();
  validatorId = v!.id;
  await db.insert(wallets).values([
    { userId, address: VOTE, label: 'Val', kind: 'validator_vote', validatorId },
    { userId, address: IDENT, label: 'Val', kind: 'validator_identity', validatorId },
  ]);
});

const price = () => 150;
const stats = { epoch: E, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 28_000_000_000n, voteCostLamports: 2_000_000_000n, mevToValidatorLamports: 0n, inflationLamports: 0n };

describe('identityEpoch — Trillium epoch', () => {
  it('reconciled epoch → BLOCK_REWARD + VOTE_FEES absorbing tolerance', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const rpc = rpcWith({ getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot === S ? 10_000_000_000n : 10_000_000_000n + 28_000_000_000n - 2_003_000_000n }) });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps);
    expect(r.complete).toBe(true);
    expect(r.unreconciled).toBe(0n);
    expect(r.voteFees).toBe(2_003_000_000n);
    const rows = r.rows(price).filter(Boolean);
    expect(rows.map((x) => [x!.type, x!.direction, x!.amountRaw])).toEqual([
      ['BLOCK_REWARD', 'in', '28000000000'],
      ['VOTE_FEES', 'out', '2003000000'],
    ]);
  });

  it('unexplained −2 SOL below the epoch block rewards → VALIDATOR_UNRECONCILED out, no scan', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const end = 10_000_000_000n + 28_000_000_000n - 2_000_000_000n - 2_000_000_000n;
    const scanned: Array<[number, number]> = [];
    const rpc = rpcWith({
      getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot === S ? 10_000_000_000n : end }),
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> { scanned.push([from, to]); },
    });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps);
    expect(r.unreconciled).toBe(-2_000_000_000n);
    expect(r.rows(price).filter(Boolean).map((x) => x!.type)).toContain('VALIDATOR_UNRECONCILED');
    expect(scanned).toEqual([]);
  });

  // 1 SOL of block rewards: a 5 SOL transfer is well above the corridor and the search can see it.
  const smallStats = { ...stats, blockRewardLamports: 1_000_000_000n, voteCostLamports: 2_000_000_000n };
  const X = S + 100_000;

  it('large residual on a stats epoch: probe search finds the transfer and the epoch reconciles', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const scanned: Array<[number, number]> = [];
    let probeCalls = 0;
    const rpc = rpcWith({
      // start 10 SOL, +1 reward, −2 fees, −5 unknown transfer at X → 4 SOL from X on
      getFirstTxAtOrAfter: async (_a, slot) => { probeCalls++; return { slot: slot + 1, preBalance: slot >= X ? 4_000_000_000n : 10_000_000_000n }; },
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> {
        scanned.push([from, to]);
        if (from <= X && X <= to) yield { signature: 'xferSig', slot: X, isVote: false, delta: -5_000_005_000n };
      },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [withdrawTx(X, 5_000_000_000)], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats: smallStats }, deps);
    expect(r.unreconciled).toBe(0n);
    expect(r.voteFees).toBe(2_000_000_000n);
    expect(r.inserted).toBeGreaterThan(0);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]![1] - scanned[0]![0]).toBeLessThan(256);
    expect(scanned[0]![0]).toBeLessThanOrEqual(X);
    expect(scanned[0]![1]).toBeGreaterThanOrEqual(X);
    expect(probeCalls).toBeLessThanOrEqual(2 + 12);
    expect(r.rows(price).filter(Boolean).map((x) => x!.type)).not.toContain('VALIDATOR_UNRECONCILED');
    const real = await getDb().select().from(transfers);
    expect(real.map((t) => [t.signature, t.direction, t.amountRaw])).toContainEqual(['xferSig', 'out', '5000000000']);
  });

  it('a scan failure mid-search leaves an operator log line and fails the epoch', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rpc = rpcWith({
      getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot >= X ? 4_000_000_000n : 10_000_000_000n }),
      scanAddressTxs: async function* (): AsyncGenerator<ScannedTx> { throw new Error('rpc down'); },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [], solPrice: async () => price };
    await expect(identityEpoch(userId, b, E, { isLastClosed: false, stats: smallStats }, deps)).rejects.toThrow('rpc down');
    expect(warn.mock.calls.some((c) => /probe search epoch 1000 .* failed/.test(String(c[0])))).toBe(true);
    warn.mockRestore();
  });

  // Unreachable with the real RPC (the row's own tx would be `last`); kept to pin that rows inside the search window never trigger a scan.
  it('a known row in the overhang past the epoch end counts as known: no scan', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const scanned: Array<[number, number]> = [];
    await getDb().insert(transfers).values({
      userId, walletId: b.identity.id, signature: 'lateSig', blockTime: new Date(1_800_000_000_000), direction: 'out',
      fromAddress: IDENT, toAddress: COLD, mint: 'So11111111111111111111111111111111111111111', amount: '5', amountRaw: '5000000000', decimals: 9,
      type: 'TRANSFER', slot: String(NEXT + 10),
    });
    const rpc = rpcWith({
      // Silent across the boundary: the closing anchor is the first tx 5000 slots into the next epoch, after the known row.
      // Right child delta −6 SOL minus the known −5 SOL leaves −1 SOL, inside the vote-fee drain bound (5000 × ~218k slots ≈ 1.09 SOL).
      getFirstTxAtOrAfter: async (_a, slot) => (slot >= NEXT ? { slot: NEXT + 5001, preBalance: 4_000_000_000n } : { slot: slot + 1, preBalance: 10_000_000_000n }),
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> { scanned.push([from, to]); },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats: smallStats }, deps);
    expect(scanned).toEqual([]);
    expect(r.unreconciled).toBe(-5_000_000_000n);
  });

  it('pre-coverage or stat-less epochs stay terminal partial without touching RPC', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    let calls = 0;
    const rpc = rpcWith({ getFirstTxAtOrAfter: async () => { calls++; return null; } });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    expect((await identityEpoch(userId, b, 333, { isLastClosed: true, stats: null }, deps)).complete).toBe(false);
    expect((await identityEpoch(userId, b, E, { isLastClosed: false, stats: null }, deps)).complete).toBe(false);
    expect(calls).toBe(0);
  });
});

describe('identityEpoch — row dating', () => {
  it('dates rows at the first block time at/after the next epoch start (skipped slots)', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const rpc = rpcWith({
      getBlockTime: async (slot) => (slot < NEXT + 2 ? null : 1_800_000_000 + (slot - NEXT)),
      getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot === S ? 10_000_000_000n : 35_997_000_000n }),
    });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps);
    expect(r.blockTime).toBe(1_800_000_002);
    const rows = r.rows(price).filter(Boolean);
    expect(rows.every((x) => x!.blockTime!.getTime() === 1_800_000_002_000 && x!.slot === String(NEXT - 1))).toBe(true);
  });

  it('never dates a row "now": no block time near the epoch boundary → throws', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const rpc = rpcWith({
      getBlockTime: async () => null,
      getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: 10_000_000_000n }),
    });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    await expect(identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps)).rejects.toThrow(/no block time near slot/);
  });
});

describe('identityEpoch — RPC last-closed epoch', () => {
  it('scans only the jump interval and ingests the real withdrawal', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const leaders = new Map<number, string>([[S + 100, IDENT], [S + 300, IDENT]]);
    const scanned: Array<[number, number]> = [];
    let anchorCalls = 0;
    const rpc = rpcWith({
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, (_, i) => leaders.get(start + i) ?? 'other'),
      getBlockReward: async (slot) =>
        slot === S + 100 ? { lamports: 3_000_000n, postBalance: 10_002_500_000n }
        : slot === S + 300 ? { lamports: 3_000_000n, postBalance: 8_004_000_000n } : null,
      getFirstTxAtOrAfter: async (_a, slot) => { anchorCalls++; return slot === S ? { slot: S + 1, preBalance: 10_000_000_000n } : { slot: slot + 1, preBalance: 8_004_000_000n }; },
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> {
        scanned.push([from, to]);
        yield { signature: 'v1', slot: from, isVote: true, delta: -5000n };
        yield { signature: 'xferSig', slot: S + 200, isVote: false, delta: -2_000_005_000n };
      },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [withdrawTx(S + 200)], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: true, stats: null }, deps);
    expect(scanned).toEqual([[S + 101, S + 300]]);
    // The RPC epoch has leader anchors; the probe search never runs on it.
    expect(anchorCalls).toBe(2);
    expect(r.blockRewards).toBe(6_000_000n);
    expect(r.complete).toBe(true);
    const real = await getDb().select().from(transfers);
    expect([...new Set(real.map((t) => t.signature))]).toEqual(['xferSig']);
    expect(r.unreconciled).toBe(0n);
  });

  it('a leader slot right before the first tx collapses into one anchor and is not counted twice', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const scanned: Array<[number, number]> = [];
    // Leader at S, first identity tx at S+1: its preBalance already includes the S block reward.
    const rpc = rpcWith({
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, (_, i) => (start + i === S ? IDENT : 'other')),
      getBlockReward: async (slot) => (slot === S ? { lamports: 3_000_000n, postBalance: 10_003_000_000n } : null),
      getFirstTxAtOrAfter: async (_a, slot) => (slot === S ? { slot: S + 1, preBalance: 10_003_000_000n } : { slot: slot + 1, preBalance: 10_001_000_000n }),
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> { scanned.push([from, to]); },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: true, stats: null }, deps);
    expect(scanned).toEqual([]);
    expect(r.balanceStart).toBe(10_000_000_000n);
    expect(r.blockRewards).toBe(3_000_000n);
    expect(r.voteFees).toBe(2_000_000n);
    expect(r.unreconciled).toBe(0n);
  });
});

describe('identityEpoch — RPC failure modes', () => {
  const twoLeaders = (scan: ValidatorRpc['scanAddressTxs']): ValidatorRpc => {
    const leaders = new Set([S + 100, S + 300]);
    return rpcWith({
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, (_, i) => (leaders.has(start + i) ? IDENT : 'other')),
      getBlockReward: async (slot) =>
        slot === S + 100 ? { lamports: 3_000_000n, postBalance: 10_002_500_000n }
        : slot === S + 300 ? { lamports: 3_000_000n, postBalance: 8_004_000_000n } : null,
      getFirstTxAtOrAfter: async (_a, slot) => (slot === S ? { slot: S + 1, preBalance: 10_000_000_000n } : { slot: slot + 1, preBalance: 8_004_000_000n }),
      scanAddressTxs: scan,
    });
  };

  it('a jump the scan cannot explain is booked as VALIDATOR_UNRECONCILED, not vote fees', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const rpc = twoLeaders(async function* (_a, from): AsyncGenerator<ScannedTx> {
      yield { signature: 'v1', slot: from, isVote: true, delta: -5000n };
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: true, stats: null }, deps);
    // Jump −2.0015 SOL, scan explains −0.000005 SOL.
    expect(r.unreconciled).toBe(-2_001_495_000n);
    expect(r.voteFees).toBe(505_000n);
    expect(r.rows(price).filter(Boolean).map((x) => [x!.type, x!.direction, x!.amountRaw])).toEqual([
      ['BLOCK_REWARD', 'in', '6000000'],
      ['VOTE_FEES', 'out', '505000'],
      ['VALIDATOR_UNRECONCILED', 'out', '2001495000'],
    ]);
  });

  it('a non-skip getBlock error fails the epoch and stops fetching further leader slots', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    let calls = 0;
    const rpc = rpcWith({
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, () => (start === S ? IDENT : 'other')),
      getBlockReward: async (slot) => {
        calls++;
        await new Promise((r) => setImmediate(r));
        if (slot === S + 5) throw new Error('rpc down');
        return null;
      },
      getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: 10_000_000_000n }),
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [], solPrice: async () => price };
    await expect(identityEpoch(userId, b, E, { isLastClosed: true, stats: null }, deps)).rejects.toThrow('rpc down');
    // Let any still-running workers drain before counting.
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBeLessThan(50);
  });
});

describe('dedupeAnchors', () => {
  it('keeps one anchor per slot, preferring the block-reward anchor', () => {
    const out = dedupeAnchors([
      { slot: 10, balance: 5n, reward: 0n },
      { slot: 10, balance: 8n, reward: 3n },
      { slot: 20, balance: 7n, reward: 0n },
      { slot: 30, balance: 9n, reward: 2n },
      { slot: 30, balance: 9n, reward: 0n },
    ]);
    expect(out).toEqual([
      { slot: 10, balance: 8n, reward: 3n },
      { slot: 20, balance: 7n, reward: 0n },
      { slot: 30, balance: 9n, reward: 2n },
    ]);
  });
});
