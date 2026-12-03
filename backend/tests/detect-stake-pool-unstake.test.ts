/**
 * Helius mistypes SPL Stake Pool withdraws (LST redemption, e.g. JSOL → SOL)
 * as APPROVE. A real SOL inflow lands on the wallet in the same tx, so showing
 * "Approve" is wrong — economically it's an unstake. `detectStakePoolUnstakes`
 * finds these by program-id + a real inbound SOL leg, so sync can re-tag them
 * as UNSTAKE_SOL. It must NOT fire on genuine allowance approves (no stake-pool
 * program) or on deposits INTO the pool (SOL leaves the wallet, not arrives).
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeTransaction,
  detectStakePoolUnstakes,
} from '../src/adapters/normalize.js';
import { type EnhancedTransaction } from '../src/adapters/helius-types.js';

const WALLET = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';
const POOL_AUTHORITY = 'AXu3DTw9AFq9FDTzX4vqA3XiT7LjrS5DpbsZaPpEx6qR';
const STAKE_POOL_PROGRAM = 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';

// An APPROVE tx that is really a stake-pool withdraw: Helius emits no
// nativeTransfer, but accountData shows the wallet gaining SOL and the pool
// authority losing it. `synthesizeMissingSolLeg` recovers the SOL-in leg.
function unstakeTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'APPROVE',
    source: 'SOLANA_PROGRAM_LIBRARY',
    fee: 36285,
    feePayer: WALLET,
    slot: 430026271,
    nativeTransfers: [],
    tokenTransfers: [
      { mint: JSOL, tokenAmount: 49.746875, fromUserAccount: WALLET, toUserAccount: '' },
    ],
    accountData: [
      { account: WALLET, nativeBalanceChange: 67739185176, tokenBalanceChanges: [] },
      { account: POOL_AUTHORITY, nativeBalanceChange: -67739221461, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: TOKEN_PROGRAM, accounts: [], data: '', innerInstructions: [] },
      { programId: STAKE_POOL_PROGRAM, accounts: [], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

// A genuine allowance APPROVE — delegate permission, no stake pool, no SOL
// arrives. Must NOT be re-tagged.
function allowanceApproveTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'APPROVE',
    source: 'TOKEN_PROGRAM',
    fee: 5000,
    feePayer: WALLET,
    slot: 430026300,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [{ account: WALLET, nativeBalanceChange: -5000, tokenBalanceChanges: [] }],
    instructions: [
      { programId: TOKEN_PROGRAM, accounts: [], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

// Stake pool present, but SOL LEAVES the wallet (a deposit / stake INTO the
// pool). Not an unstake — must NOT be re-tagged.
function stakeDepositTx(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1767300000,
    type: 'APPROVE',
    source: 'SOLANA_PROGRAM_LIBRARY',
    fee: 5000,
    feePayer: WALLET,
    slot: 430026400,
    nativeTransfers: [{ fromUserAccount: WALLET, toUserAccount: POOL_AUTHORITY, amount: 5000000000 }],
    tokenTransfers: [],
    accountData: [
      { account: WALLET, nativeBalanceChange: -5000000000, tokenBalanceChanges: [] },
      { account: POOL_AUTHORITY, nativeBalanceChange: 5000000000, tokenBalanceChanges: [] },
    ],
    instructions: [
      { programId: STAKE_POOL_PROGRAM, accounts: [], data: '', innerInstructions: [] },
    ],
  } as unknown as EnhancedTransaction;
}

const opts = { wallet: WALLET };

describe('detectStakePoolUnstakes', () => {
  it('flags an APPROVE that is a stake-pool withdraw with a real SOL inflow', () => {
    const tx = unstakeTx('unstakeSig11111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const flagged = detectStakePoolUnstakes(legs, new Map([[tx.signature, tx]]));
    expect(flagged.has(tx.signature)).toBe(true);
  });

  it('does NOT flag a genuine allowance approve (no stake pool, no SOL in)', () => {
    const tx = allowanceApproveTx('allowSig111111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const flagged = detectStakePoolUnstakes(legs, new Map([[tx.signature, tx]]));
    expect(flagged.has(tx.signature)).toBe(false);
  });

  it('does NOT flag a stake DEPOSIT (stake pool present but SOL leaves the wallet)', () => {
    const tx = stakeDepositTx('depositSig11111111111111111111111111111111');
    const legs = normalizeTransaction(tx, opts);
    const flagged = detectStakePoolUnstakes(legs, new Map([[tx.signature, tx]]));
    expect(flagged.has(tx.signature)).toBe(false);
  });
});
