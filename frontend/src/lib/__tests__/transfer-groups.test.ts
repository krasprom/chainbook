import { describe, it, expect } from 'vitest';
import { housekeepingGroupKey, isEpochLabelled, isJitoHousekeeping, mevGroupKey } from '../transfer-groups';

const base = { walletId: 'w1', epoch: 1066, txSource: 'JITO_TIP_PAYMENT' };
const validatorOf = (w: string) => (w === 'vote' || w === 'ident' ? 'val-1' : null);

describe('Jito housekeeping grouping', () => {
  it('groups tip-receiver and block-builder rows of one wallet and epoch', () => {
    expect(housekeepingGroupKey({ ...base, type: 'CHANGE_TIP_RECEIVER' })).toBe('jito:w1:1066');
    expect(housekeepingGroupKey({ ...base, type: 'CHANGE_BLOCK_BUILDER' })).toBe('jito:w1:1066');
    expect(housekeepingGroupKey({ ...base, type: 'CHANGE_TIP_RECEIVER', epoch: 1067 })).toBe('jito:w1:1067');
  });

  it('includes the identity\'s fee-only Jito txs but not ordinary fees', () => {
    expect(isJitoHousekeeping({ ...base, type: 'FEE' })).toBe(true);
    expect(isJitoHousekeeping({ ...base, type: 'FEE', txSource: 'SYSTEM_PROGRAM' })).toBe(false);
    expect(isJitoHousekeeping({ ...base, type: 'FEE', txSource: null })).toBe(false);
  });

  it('never groups rows without an epoch or of other types', () => {
    expect(isJitoHousekeeping({ ...base, type: 'CHANGE_TIP_RECEIVER', epoch: null })).toBe(false);
    expect(housekeepingGroupKey({ ...base, type: 'MEV_COMMISSION' })).toBeNull();
    expect(housekeepingGroupKey({ ...base, type: 'TRANSFER' })).toBeNull();
  });
});

describe('MEV per-epoch grouping', () => {
  it('pairs the vote claim with the identity TDA rent of the same validator and epoch', () => {
    expect(mevGroupKey({ walletId: 'vote', type: 'MEV_COMMISSION', epoch: 1065 }, validatorOf)).toBe('mev:val-1:1065');
    expect(mevGroupKey({ walletId: 'ident', type: 'INIT_TIP_DISTRIBUTION_ACCOUNT', epoch: 1065 }, validatorOf)).toBe('mev:val-1:1065');
    expect(mevGroupKey({ walletId: 'ident', type: 'INIT_TIP_DISTRIBUTION_ACCOUNT', epoch: 1066 }, validatorOf)).toBe('mev:val-1:1066');
  });

  it('leaves rows of plain wallets, other types and unknown epochs alone', () => {
    expect(mevGroupKey({ walletId: 'w1', type: 'MEV_COMMISSION', epoch: 1065 }, validatorOf)).toBeNull();
    expect(mevGroupKey({ walletId: 'vote', type: 'TRANSFER', epoch: 1065 }, validatorOf)).toBeNull();
    expect(mevGroupKey({ walletId: 'vote', type: 'MEV_COMMISSION', epoch: null }, validatorOf)).toBeNull();
  });

  it('labels MEV and TDA-init rows with their epoch', () => {
    expect(isEpochLabelled({ type: 'MEV_COMMISSION', epoch: 1065 })).toBe(true);
    expect(isEpochLabelled({ type: 'INIT_TIP_DISTRIBUTION_ACCOUNT', epoch: 1065 })).toBe(true);
    expect(isEpochLabelled({ type: 'CHANGE_TIP_RECEIVER', epoch: 1065 })).toBe(false);
  });
});
