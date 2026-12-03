/**
 * Regression: Helius mistypes stake-pool token movements (e.g. JSOL landing on
 * a fee/reward wallet) as APPROVE. normalizeLeg used to skip ALL tokenTransfers
 * when tx.type was APPROVE/REVOKE ("delegate-authority snapshot, no real
 * movement"), silently dropping the genuine inflow. Verified on a real wallet:
 * 19 JSOL inflows to a fee wallet vanished, all APPROVE-typed. A true Token
 * `Approve` moves no tokens, so Helius emits no tokenTransfer at all — meaning a
 * tokenTransfer where the wallet IS a real endpoint is always a real movement,
 * regardless of the APPROVE label. The `!walletIsFrom && !walletIsTo` guard
 * already drops phantom routing legs, so the blanket APPROVE skip only ever
 * dropped real movements.
 */
import { describe, it, expect } from 'vitest';
import { normalizeTransaction } from '../src/adapters/normalize.js';
import { type EnhancedTransaction } from '../src/adapters/helius-types.js';

const FEE_WALLET = '8BYmtxKY1LuvjesaMi1nkXcj6ghuq48iiGKq2jNpnrNY';
const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';
const SENDER = 'A8BF7UDkKEXaMPLEsender11111111111111111111';

// The 3GPEMJSM… shape: APPROVE-typed, but the wallet genuinely receives JSOL.
function approveWithJsolInflow(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1782856358,
    type: 'APPROVE',
    source: 'SOLANA_PROGRAM_LIBRARY',
    fee: 5000,
    feePayer: SENDER,
    slot: 430000000,
    nativeTransfers: [],
    tokenTransfers: [
      { mint: JSOL, tokenAmount: 0.000074357, fromUserAccount: SENDER, toUserAccount: FEE_WALLET },
    ],
    accountData: [
      {
        account: 'GLysLmE2bwaTNCioDoadMvt9A4RvdFokE4BZwuFoeSn4',
        nativeBalanceChange: 0,
        tokenBalanceChanges: [
          { userAccount: FEE_WALLET, mint: JSOL, rawTokenAmount: { tokenAmount: '74357', decimals: 9 } },
        ],
      },
    ],
    instructions: [],
  } as unknown as EnhancedTransaction;
}

// A genuine Token `Approve` (delegate authority) moves no tokens: Helius emits
// no tokenTransfer. Nothing should be emitted for the wallet either way.
function genuineAllowanceApprove(sig: string): EnhancedTransaction {
  return {
    signature: sig,
    timestamp: 1782856358,
    type: 'APPROVE',
    source: 'TOKEN_PROGRAM',
    fee: 5000,
    feePayer: FEE_WALLET,
    slot: 430000001,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [{ account: FEE_WALLET, nativeBalanceChange: -5000, tokenBalanceChanges: [] }],
    instructions: [],
  } as unknown as EnhancedTransaction;
}

describe('APPROVE tx with a real token movement is not dropped', () => {
  it('emits an in-leg for a JSOL inflow even though tx.type is APPROVE', () => {
    const tx = approveWithJsolInflow('3GPEMJSMxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
    const rows = normalizeTransaction(tx, { wallet: FEE_WALLET });
    const inLegs = rows.filter((r) => r.direction === 'in' && r.mint === JSOL);
    expect(inLegs).toHaveLength(1);
    expect(inLegs[0]!.amountRaw).toBe('74357');
    expect(inLegs[0]!.counterparty).toBe(SENDER);
  });

  it('emits nothing token-side for a genuine allowance approve (no tokenTransfer)', () => {
    const tx = genuineAllowanceApprove('allowXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
    const rows = normalizeTransaction(tx, { wallet: FEE_WALLET });
    const tokenLegs = rows.filter((r) => r.mint === JSOL);
    expect(tokenLegs).toHaveLength(0);
  });
});
