import { describe, it, expect } from 'vitest';
import { normalizeTransaction, normalizeTransactions } from '../src/adapters/normalize.js';
import { SOL_MINT_NORMALIZED, type EnhancedTransaction } from '../src/adapters/helius-types.js';

// A hostile SPL token can legally set `decimals` anywhere in u8 (0-255), and
// Helius reports the malformed value verbatim. If it reaches humanToRaw's
// toFixed(decimals) (max 100) or a BigInt() over a malformed amount, the throw
// aborts the WHOLE wallet sync and — because the cursor only advances on success
// — every subsequent sync re-fetches the crafted tx and re-crashes. That's a
// permanent, sprayable per-wallet sync DoS. normalizeTransaction must be total.

const WALLET = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const OTHER = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j';
const HOSTILE = 'PoisoN1111111111111111111111111111111111111';

function baseTx(overrides: Partial<EnhancedTransaction> = {}): EnhancedTransaction {
  return {
    description: '',
    type: 'TRANSFER',
    source: 'SYSTEM_PROGRAM',
    fee: 5000,
    feePayer: OTHER,
    signature: 'sigPoison',
    slot: 1,
    timestamp: 1_700_000_000,
    nativeTransfers: [],
    tokenTransfers: [],
    accountData: [],
    transactionError: null,
    instructions: [],
    events: {},
    ...overrides,
  };
}

describe('normalize — hostile on-chain values must not crash the pipeline', () => {
  it('a token with absurd decimals (u8=200) does not throw and yields a finite integer amount', () => {
    const tx = baseTx({
      tokenTransfers: [
        {
          fromUserAccount: OTHER,
          toUserAccount: WALLET,
          fromTokenAccount: 'ta1',
          toTokenAccount: 'ta2',
          tokenAmount: 1,
          mint: HOSTILE,
        },
      ],
      accountData: [
        {
          account: WALLET,
          nativeBalanceChange: 0,
          tokenBalanceChanges: [
            {
              userAccount: WALLET,
              tokenAccount: 'ta2',
              mint: HOSTILE,
              rawTokenAmount: { tokenAmount: '1', decimals: 200 },
            },
          ],
        },
      ],
    });
    let rows: ReturnType<typeof normalizeTransaction> | undefined;
    expect(() => {
      rows = normalizeTransaction(tx, { wallet: WALLET });
    }).not.toThrow();
    const leg = rows!.find((r) => r.mint === HOSTILE);
    expect(leg).toBeDefined();
    expect(/^\d+$/.test(leg!.amountRaw)).toBe(true);
  });

  it('a malformed non-integer native amount does not throw', () => {
    const tx = baseTx({
      nativeTransfers: [
        { fromUserAccount: OTHER, toUserAccount: WALLET, amount: 1.5 as unknown as number },
      ],
      accountData: [{ account: WALLET, nativeBalanceChange: 1, tokenBalanceChanges: [] }],
    });
    expect(() => normalizeTransaction(tx, { wallet: WALLET })).not.toThrow();
  });

  it('one throwing tx does not abort the whole batch — the sync survives poison', () => {
    const good1 = baseTx({
      signature: 'good1',
      nativeTransfers: [{ fromUserAccount: OTHER, toUserAccount: WALLET, amount: 1000 }],
      accountData: [{ account: WALLET, nativeBalanceChange: 1000, tokenBalanceChanges: [] }],
    });
    // A malformed integer-string in a token balance change reaches an unguarded
    // BigInt() in the netted path and throws; the batch must isolate it.
    const poison = baseTx({
      signature: 'poison',
      accountData: [
        {
          account: WALLET,
          nativeBalanceChange: 0,
          tokenBalanceChanges: [
            {
              userAccount: WALLET,
              tokenAccount: 'ta',
              mint: HOSTILE,
              rawTokenAmount: { tokenAmount: 'not-a-number', decimals: 6 },
            },
          ],
        },
      ],
    });
    const good2 = baseTx({
      signature: 'good2',
      nativeTransfers: [{ fromUserAccount: OTHER, toUserAccount: WALLET, amount: 2000 }],
      accountData: [{ account: WALLET, nativeBalanceChange: 2000, tokenBalanceChanges: [] }],
    });
    let rows: ReturnType<typeof normalizeTransactions> | undefined;
    expect(() => {
      rows = normalizeTransactions([good1, poison, good2], { wallet: WALLET, mode: 'netted' });
    }).not.toThrow();
    // Both good txs still produced their SOL legs.
    expect(rows!.filter((r) => r.mint === SOL_MINT_NORMALIZED).length).toBeGreaterThanOrEqual(2);
  });
});
