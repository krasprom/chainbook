import { describe, it, expect } from 'vitest';
import { tagForType, isFeeLeg } from '../src/services/tax-export/events.js';

describe('tagForType', () => {
  it('tags staking rewards as income', () => {
    expect(tagForType('STAKE_REWARD')).toBe('staking_reward');
    expect(tagForType('REWARD')).toBe('staking_reward');
  });
  it('tags validator module rows', () => {
    expect(tagForType('VALIDATOR_INFLATION')).toBe('staking_reward');
    expect(tagForType('BLOCK_REWARD')).toBe('staking_reward');
    expect(tagForType('MEV_COMMISSION')).toBe('staking_reward');
    expect(tagForType('VOTE_FEES')).toBe('fee');
    expect(tagForType('VALIDATOR_UNRECONCILED')).toBeNull();
  });
  it('tags bridge protocols', () => {
    expect(tagForType('WORMHOLE')).toBe('bridge');
    expect(tagForType('MAYAN_FINANCE')).toBe('bridge');
    expect(tagForType('BRIDGE')).toBe('bridge');
  });
  it('tags fee/system types', () => {
    expect(tagForType('FEE')).toBe('fee');
    expect(tagForType('CREATE_LOOKUP_TABLE')).toBe('fee');
  });
  it('returns null for plain transfers and swaps', () => {
    expect(tagForType('TRANSFER')).toBeNull();
    expect(tagForType('SWAP')).toBeNull();
  });
});

describe('isFeeLeg', () => {
  it('flags rent-overhead and FEE legs', () => {
    expect(isFeeLeg({ type: 'TRANSFER', isRentOverhead: true })).toBe(true);
    expect(isFeeLeg({ type: 'FEE', isRentOverhead: false })).toBe(true);
    expect(isFeeLeg({ type: 'EXTEND_LOOKUP_TABLE', isRentOverhead: false })).toBe(true);
    // Vote fees are an expense paid in SOL: an economic out-leg (disposal at FMV), not gas glued to another leg.
    expect(isFeeLeg({ type: 'VOTE_FEES', isRentOverhead: false })).toBe(false);
  });
  it('does not flag economic legs', () => {
    expect(isFeeLeg({ type: 'SWAP', isRentOverhead: false })).toBe(false);
  });
});
