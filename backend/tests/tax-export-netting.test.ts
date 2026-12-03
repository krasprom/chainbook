import { describe, it, expect } from 'vitest';
import { nettedGroups } from '../src/services/tax-export/netting.js';
import type { LedgerRow } from '../src/services/tax-export/extract.js';

const SOL = 'So11111111111111111111111111111111111111111';
function row(o: Partial<LedgerRow>): LedgerRow {
  return { signature: 's', blockTime: new Date('2026-03-01T10:00:00Z'), direction: 'in',
    fromAddress: 'F', toAddress: 'T', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: '1000000000',
    priceUsd: '150', decimals: 9, walletId: 'wA', type: 'TRANSFER', isSpam: false, isBlocked: false,
    visible: true, isRentOverhead: false, ...o };
}

describe('nettedGroups — malformed price never yields a NaN leg (TAX-005)', () => {
  const MINT = 'Tok1111111111111111111111111111111111111111';
  it('a NaN price string produces usd:null (so the missing-price caveat fires, not "NaN" in the CSV)', () => {
    const g = nettedGroups(
      [row({ mint: MINT, symbol: 'TKN', direction: 'in', priceUsd: 'NaN', amount: '5', amountRaw: '5000000' })],
      { perWallet: false },
    );
    expect(g[0]!.netIn[0]!.usd).toBeNull();
  });
  it('an Infinity price string produces usd:null', () => {
    const g = nettedGroups(
      [row({ mint: MINT, symbol: 'TKN', direction: 'in', priceUsd: 'Infinity', amount: '5', amountRaw: '5000000' })],
      { perWallet: false },
    );
    expect(g[0]!.netIn[0]!.usd).toBeNull();
  });
  it('a valid price still computes usd', () => {
    const g = nettedGroups(
      [row({ mint: MINT, symbol: 'TKN', direction: 'in', priceUsd: '2', amount: '5', amountRaw: '5000000' })],
      { perWallet: false },
    );
    expect(g[0]!.netIn[0]!.usd).toBe(10);
  });
});

describe('nettedGroups perWallet', () => {
  it('keeps out(wA) and in(wB) of one signature as TWO groups when perWallet=true', () => {
    const g = nettedGroups([
      row({ direction: 'out', walletId: 'wA' }),
      row({ direction: 'in', walletId: 'wB' }),
    ], { perWallet: true });
    expect(g).toHaveLength(2);
    expect(g.find((x) => x.walletId === 'wA')!.netOut[0]!.amountRaw).toBe(1000000000n);
    expect(g.find((x) => x.walletId === 'wB')!.netIn[0]!.amountRaw).toBe(1000000000n);
  });
  it('nets out+in of one signature to zero when perWallet=false', () => {
    const g = nettedGroups([
      row({ direction: 'out', walletId: 'wA' }),
      row({ direction: 'in', walletId: 'wB' }),
    ], { perWallet: false });
    expect(g).toHaveLength(1);
    expect(g[0]!.netOut).toHaveLength(0);
    expect(g[0]!.netIn).toHaveLength(0);
  });
});
