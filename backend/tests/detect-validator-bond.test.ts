/**
 * The validator security-bond program (`BondQ7Kq…`, on-chain IDL name
 * "jbond") is not a standard SPL instruction, so Helius returns UNKNOWN.
 * Economically these are collateral movements: a `bond_top_up` sends SOL into
 * the ValidatorBond PDA (deposit), a `bond_withdraw` / `bond_claim` pulls SOL
 * back out (withdraw). `detectValidatorBondOps` maps each such signature to the
 * right type by the wallet's net SOL direction, so sync can re-tag them. Non-
 * bond txs (no BondQ7Kq program) are left untouched.
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeTransaction,
  detectValidatorBondOps,
} from '../src/adapters/normalize.js';
import { type EnhancedTransaction } from '../src/adapters/helius-types.js';

const WALLET = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';
const BOND_PDA = '4e5C7Ax5GgZKceqrnRPZvAHztyVngg1uurwdBqrYfWd6';
const BOND_PROGRAM = 'BondQ7KqZreTcW2UbeTNDcLCJQ3aXAtLn2Fm6ftaJDU';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

// bond_top_up: 5 SOL leaves the wallet into the ValidatorBond PDA.
function bondTopUpTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'UNKNOWN',
    source: 'UNKNOWN',
    fee: 16907,
    feePayer: WALLET,
    slot: 430026271,
    nativeTransfers: [{ fromUserAccount: WALLET, toUserAccount: BOND_PDA, amount: 5000000000 }],
    tokenTransfers: [],
    accountData: [
      { account: WALLET, nativeBalanceChange: -5000016907, tokenBalanceChanges: [] },
      { account: BOND_PDA, nativeBalanceChange: 5000000000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: COMPUTE_BUDGET, accounts: [], data: '', innerInstructions: [] },
      { programId: BOND_PROGRAM, accounts: [BOND_PDA, WALLET], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

// bond_withdraw: 3 SOL comes back from the ValidatorBond PDA to the wallet.
function bondWithdrawTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300001,
    type: 'UNKNOWN',
    source: 'UNKNOWN',
    fee: 5000,
    feePayer: WALLET,
    slot: 430026300,
    nativeTransfers: [{ fromUserAccount: BOND_PDA, toUserAccount: WALLET, amount: 3000000000 }],
    tokenTransfers: [],
    accountData: [
      { account: WALLET, nativeBalanceChange: 3000000000, tokenBalanceChanges: [] },
      { account: BOND_PDA, nativeBalanceChange: -3000000000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: BOND_PROGRAM, accounts: [BOND_PDA, WALLET], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

// A plain SOL transfer, no bond program. Must NOT be re-tagged.
function plainTransferTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300002,
    type: 'TRANSFER',
    source: 'SYSTEM_PROGRAM',
    fee: 5000,
    feePayer: WALLET,
    slot: 430026400,
    nativeTransfers: [{ fromUserAccount: WALLET, toUserAccount: BOND_PDA, amount: 1000000000 }],
    tokenTransfers: [],
    accountData: [
      { account: WALLET, nativeBalanceChange: -1000005000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: '11111111111111111111111111111111', accounts: [], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

const opts = { wallet: WALLET };

describe('detectValidatorBondOps', () => {
  it('maps a bond_top_up (SOL out) to BOND_DEPOSIT', () => {
    const tx = bondTopUpTx('bondTopUpSig1111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const ops = detectValidatorBondOps(legs, new Map([[tx.signature, tx]]));
    expect(ops.get(tx.signature)).toBe('BOND_DEPOSIT');
  });

  it('maps a bond_withdraw (SOL in) to BOND_WITHDRAW', () => {
    const tx = bondWithdrawTx('bondWdSig111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const ops = detectValidatorBondOps(legs, new Map([[tx.signature, tx]]));
    expect(ops.get(tx.signature)).toBe('BOND_WITHDRAW');
  });

  it('does NOT flag a plain transfer with no bond program', () => {
    const tx = plainTransferTx('plainSig1111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const ops = detectValidatorBondOps(legs, new Map([[tx.signature, tx]]));
    expect(ops.has(tx.signature)).toBe(false);
  });
});
