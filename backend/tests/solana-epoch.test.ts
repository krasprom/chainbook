import { describe, it, expect } from 'vitest';
import { epochForSlot, SOLANA_SLOTS_PER_EPOCH } from '../src/lib/solana-epoch.js';

// Mainnet-beta genesis disables warmup, so epoch = floor(slot / 432_000) from
// slot 0. Anchors verified against getEpochInfo (RPC): absoluteSlot 431_749_092
// is epoch 999, whose start slot is 431_568_000.
describe('epochForSlot (mainnet-beta, no warmup)', () => {
  it('epoch 0 covers the first 432_000 slots', () => {
    expect(epochForSlot(0)).toBe(0);
    expect(epochForSlot(431_999)).toBe(0);
    expect(epochForSlot(432_000)).toBe(1);
  });

  it('matches RPC ground truth for epoch 999', () => {
    expect(epochForSlot(431_749_092)).toBe(999); // absoluteSlot mid-epoch
    expect(epochForSlot(431_568_000)).toBe(999); // epoch 999 start
    expect(epochForSlot(431_568_000 - 1)).toBe(998); // last slot of 998
  });

  it('is exactly slot / SLOTS_PER_EPOCH', () => {
    expect(epochForSlot(SOLANA_SLOTS_PER_EPOCH * 700)).toBe(700);
    expect(epochForSlot(SOLANA_SLOTS_PER_EPOCH * 700 + SOLANA_SLOTS_PER_EPOCH - 1)).toBe(700);
  });

  it('never returns negative for junk input', () => {
    expect(epochForSlot(-5)).toBe(0);
    expect(epochForSlot(Number.NaN)).toBe(0);
  });
});
