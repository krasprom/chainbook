import { describe, it, expect } from 'vitest';
import { epochStartSlot, epochEndSlot, solToLamports, lamportsToSolString } from '../src/modules/validators/epoch-math.js';
import { buildSyntheticRow, syntheticSignature, isSyntheticSignature } from '../src/modules/validators/synthetic-rows.js';
import { findJumpIntervals, settleVoteCost } from '../src/modules/validators/reconcile.js';

describe('epoch math', () => {
  it('mainnet epochs are fixed 432k slots from 0', () => {
    expect(epochStartSlot(1055)).toBe(455_760_000);
    expect(epochEndSlot(1054)).toBe(455_759_999);
  });
  it('SOL ↔ lamports', () => {
    expect(solToLamports(12.27808)).toBe(12_278_080_000n);
    expect(solToLamports(null)).toBe(0n);
    expect(lamportsToSolString(12_278_436_540n)).toBe('12.27843654');
    expect(lamportsToSolString(-5_000n)).toBe('-0.000005');
    expect(lamportsToSolString(2_000_000_000n)).toBe('2');
  });
});

describe('synthetic rows', () => {
  const base = { userId: 'u', walletId: 'w', walletAddress: 'ADDR', blockchain: 'solana', epoch: 1050, slot: 454_031_999, blockTime: new Date(0), priceUsd: 150 };
  it('positive = in, negative = out, zero = no row', () => {
    const inn = buildSyntheticRow({ ...base, type: 'BLOCK_REWARD', lamports: 28_162_420_000n })!;
    expect(inn).toMatchObject({ signature: 'epoch:1050:BLOCK_REWARD:ADDR', direction: 'in', toAddress: 'ADDR', fromAddress: '', amountRaw: '28162420000', amount: '28.16242', decimals: 9, source: 'validator_epoch', slot: '454031999', type: 'BLOCK_REWARD', priceUsd: '150' });
    const out = buildSyntheticRow({ ...base, type: 'VOTE_FEES', lamports: -2_153_700_000n })!;
    expect(out).toMatchObject({ direction: 'out', fromAddress: 'ADDR', toAddress: '', amountRaw: '2153700000' });
    expect(buildSyntheticRow({ ...base, type: 'VOTE_FEES', lamports: 0n })).toBeNull();
  });
  it('signature helpers', () => {
    expect(syntheticSignature(7, 'VALIDATOR_INFLATION', 'ADDR')).toBe('epoch:7:VALIDATOR_INFLATION:ADDR');
    expect(isSyntheticSignature('epoch:7:VOTE_FEES:ADDR')).toBe(true);
    expect(isSyntheticSignature('5Kq…')).toBe(false);
  });
});

describe('reconcile', () => {
  it('flags only intervals that gain without reward or drain beyond vote fees', () => {
    const anchors = [
      { slot: 100, balance: 10_000_000_000n, reward: 0n },
      { slot: 200, balance: 10_000_000_000n - 400_000n + 3_000_000n, reward: 3_000_000n }, // normal: 80 votes paid
      { slot: 300, balance: 12_000_000_000n, reward: 0n },                                  // +2 SOL top-up
      { slot: 400, balance: 9_000_000_000n, reward: 1_000n },                               // −3 SOL withdraw
    ];
    const jumps = findJumpIntervals(anchors);
    expect(jumps.map((j) => [j.fromSlot, j.toSlot])).toEqual([[201, 300], [301, 400]]);
  });
  it('absorbs tolerance-size residual into vote fees, clamps to the per-epoch bound', () => {
    expect(settleVoteCost({ voteCost: 2_000_000_000n, residual: 5_000_000n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 1_995_000_000n, unreconciled: 0n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: 2_000_000_000n, residual: -3_000_000_000n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 2_000_000_000n, unreconciled: -3_000_000_000n, blockRewardFold: 0n });
    const bound = 432_000n * 5_000n;
    expect(settleVoteCost({ voteCost: bound + 1_000_000_000n, residual: 0n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: bound, unreconciled: -1_000_000_000n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: -500_000_000n, residual: 0n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 0n, unreconciled: 500_000_000n, blockRewardFold: 0n });
  });
  it('zero vote fees (Alpenglow): a positive residual inside the tolerance folds into block rewards, a negative one into fees as before', () => {
    expect(settleVoteCost({ voteCost: 0n, residual: 400_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 0n, unreconciled: 0n, blockRewardFold: 400_000n });
    expect(settleVoteCost({ voteCost: 0n, residual: -400_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 400_000n, unreconciled: 0n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: 0n, residual: 50_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 0n, unreconciled: 50_000_000n, blockRewardFold: 0n });
  });
  it('a stats-sourced fee absorbs a residual within ±5% of itself (source noise); an RPC-exact fee keeps the absolute tolerance only', () => {
    const fee = 2_000_000_000n;
    // +4% / −4%: folded, fee moves by the residual.
    expect(settleVoteCost({ voteCost: fee, residual: 80_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 1_920_000_000n, unreconciled: 0n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: fee, residual: -80_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 2_080_000_000n, unreconciled: 0n, blockRewardFold: 0n });
    // Exactly 5% folds, 6% does not.
    expect(settleVoteCost({ voteCost: fee, residual: 100_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 1_900_000_000n, unreconciled: 0n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: fee, residual: 120_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: fee, unreconciled: 120_000_000n, blockRewardFold: 0n });
    // RPC epoch: the same 4% stays unreconciled; the 0.01 SOL floor still applies.
    expect(settleVoteCost({ voteCost: fee, residual: 80_000_000n, slotsInEpoch: 432_000, statsSourced: false }))
      .toEqual({ voteFees: fee, unreconciled: 80_000_000n, blockRewardFold: 0n });
    expect(settleVoteCost({ voteCost: fee, residual: 9_000_000n, slotsInEpoch: 432_000, statsSourced: false }))
      .toEqual({ voteFees: 1_991_000_000n, unreconciled: 0n, blockRewardFold: 0n });
    // A tiny fee never widens the window below the absolute floor.
    expect(settleVoteCost({ voteCost: 50_000_000n, residual: 9_000_000n, slotsInEpoch: 432_000, statsSourced: true }))
      .toEqual({ voteFees: 41_000_000n, unreconciled: 0n, blockRewardFold: 0n });
  });
});
