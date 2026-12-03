import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type {
  EnhancedTransaction,
  WalletTransfer,
  WalletTransfersResponse,
} from '../src/adapters/helius-types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const examples = join(__dirname, '..', '..', 'examples');

function loadJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(examples, name), 'utf8')) as T;
}

describe('Helius Wallet API — api-transfer.json schema', () => {
  const resp = loadJson<WalletTransfersResponse>('api-transfer.json');

  it('has data + pagination', () => {
    expect(Array.isArray(resp.data)).toBe(true);
    expect(resp.data.length).toBeGreaterThan(0);
    expect(typeof resp.pagination.hasMore).toBe('boolean');
  });

  it('every transfer has the required shape', () => {
    for (const t of resp.data) {
      expect(typeof t.signature).toBe('string');
      expect(typeof t.timestamp).toBe('number');
      expect(['in', 'out']).toContain(t.direction);
      expect(typeof t.counterparty).toBe('string');
      expect(typeof t.mint).toBe('string');
      expect(t.symbol === null || typeof t.symbol === 'string').toBe(true);
      expect(typeof t.amount).toBe('number');
      expect(typeof t.amountRaw).toBe('string');
      expect(typeof t.decimals).toBe('number');
      expect(/^\d+$/.test(t.amountRaw)).toBe(true);
    }
  });

  it('amount is close to amountRaw / 10^decimals (Helius rounds for display)', () => {
    for (const t of resp.data) {
      const expected = Number(BigInt(t.amountRaw)) / 10 ** t.decimals;
      const rel = Math.abs(t.amount - expected) / Math.max(t.amount, 1e-12);
      expect(rel).toBeLessThan(0.05);
    }
  });
});

describe('Helius Enhanced API — api-transaction.json schema', () => {
  const txs = loadJson<EnhancedTransaction[]>('api-transaction.json');

  it('returns a non-empty array', () => {
    expect(Array.isArray(txs)).toBe(true);
    expect(txs.length).toBeGreaterThan(0);
  });

  it('every transaction has top-level required fields', () => {
    for (const tx of txs) {
      expect(typeof tx.signature).toBe('string');
      expect(typeof tx.slot).toBe('number');
      expect(typeof tx.timestamp).toBe('number');
      expect(typeof tx.fee).toBe('number');
      expect(typeof tx.feePayer).toBe('string');
      expect(typeof tx.type).toBe('string');
      expect(typeof tx.source).toBe('string');
      expect(Array.isArray(tx.nativeTransfers)).toBe(true);
      expect(Array.isArray(tx.tokenTransfers)).toBe(true);
      expect(Array.isArray(tx.accountData)).toBe(true);
      expect(Array.isArray(tx.instructions)).toBe(true);
    }
  });

  it('accountData entries reference accounts and have signed deltas', () => {
    for (const tx of txs) {
      for (const ad of tx.accountData) {
        expect(typeof ad.account).toBe('string');
        expect(typeof ad.nativeBalanceChange).toBe('number');
        expect(Array.isArray(ad.tokenBalanceChanges)).toBe(true);
        for (const tbc of ad.tokenBalanceChanges) {
          expect(typeof tbc.userAccount).toBe('string');
          expect(typeof tbc.tokenAccount).toBe('string');
          expect(typeof tbc.mint).toBe('string');
          expect(typeof tbc.rawTokenAmount.tokenAmount).toBe('string');
          expect(typeof tbc.rawTokenAmount.decimals).toBe('number');
          expect(/^-?\d+$/.test(tbc.rawTokenAmount.tokenAmount)).toBe(true);
        }
      }
    }
  });

  it('per-transaction balance changes sum to zero (excluding fee burn)', () => {
    for (const tx of txs) {
      const sumNative = tx.accountData.reduce(
        (s, ad) => s + ad.nativeBalanceChange,
        0,
      );
      expect(sumNative).toBe(-tx.fee);
    }
  });
});
