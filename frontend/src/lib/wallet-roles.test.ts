import { describe, it, expect } from 'vitest';
import { isKnownWalletFilter, optionSuffix, walletFilterQuery, walletOptions, walletRole, walletRoleChip, walletRoleTag } from './wallet-roles';
import type { Wallet } from '@/types/api';

const w = (over: Partial<Wallet>): Wallet => ({ id: 'x', address: 'A'.repeat(32), label: 'L', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: '', internal: true, kind: 'wallet', validatorId: null, ...over });

describe('walletRole / walletRoleChip', () => {
  it('maps wallet kinds to roles and chips', () => {
    expect(walletRole('validator_vote')).toBe('vote');
    expect(walletRole('validator_identity')).toBe('identity');
    expect(walletRole('wallet')).toBeNull();
    expect(walletRoleChip('validator_identity')).toBe('ident');
    expect(walletRoleChip('validator_vote')).toBe('vote');
    expect(walletRoleChip(undefined)).toBeNull();
  });
});

describe('walletOptions', () => {
  it('lists every wallet and puts a virtual vote + ident entry ahead of each validator pair', () => {
    const opts = walletOptions([
      w({ id: 'p', label: 'Main' }),
      w({ id: 'i', label: 'Validator', kind: 'validator_identity', validatorId: 'val1', address: 'IDENT' }),
      w({ id: 'v', label: 'Validator', kind: 'validator_vote', validatorId: 'val1', address: 'VOTE' }),
    ]);
    expect(opts.map((o) => [o.key, o.walletIds, optionSuffix(o)])).toEqual([
      ['p', ['p'], null],
      ['validator:val1', ['i', 'v'], 'vote + ident'],
      ['i', ['i'], 'ident'],
      ['v', ['v'], 'vote'],
    ]);
    expect(opts[1]!.address).toBe('VOTE');
  });
});

describe('isKnownWalletFilter / walletFilterQuery', () => {
  const ws = [w({ id: 'p' }), w({ id: 'v', kind: 'validator_vote', validatorId: 'val1' })];
  it('accepts live wallet ids and validator keys, rejects stale ids and empty', () => {
    expect(isKnownWalletFilter(ws, 'p')).toBe(true);
    expect(isKnownWalletFilter(ws, 'v')).toBe(true);
    expect(isKnownWalletFilter(ws, 'validator:val1')).toBe(true);
    expect(isKnownWalletFilter(ws, 'validator:gone')).toBe(false);
    expect(isKnownWalletFilter(ws, '')).toBe(false);
  });
  it('maps validator keys to validatorId and plain ids to walletId', () => {
    expect(walletFilterQuery('validator:val1')).toEqual({ validatorId: 'val1' });
    expect(walletFilterQuery('p')).toEqual({ walletId: 'p' });
    expect(walletFilterQuery('')).toEqual({});
  });
});

describe('walletRoleTag', () => {
  it('tells the two validator wallets apart and leaves plain wallets untagged', () => {
    const ws = [w({ id: 'p' }), w({ id: 'v', kind: 'validator_vote', validatorId: 'val1' }), w({ id: 'i', kind: 'validator_identity', validatorId: 'val1' })];
    expect(walletRoleTag(ws, 'v')).toBe('vote');
    expect(walletRoleTag(ws, 'i')).toBe('identity');
    expect(walletRoleTag(ws, 'p')).toBeNull();
    expect(walletRoleTag(ws, 'missing')).toBeNull();
  });
});
