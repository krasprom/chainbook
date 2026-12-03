import { describe, it, expect } from 'vitest';
import { detectSwapMisclassifications } from '../src/adapters/normalize.js';
import { SOL_MINT_NORMALIZED, type WalletTransfer } from '../src/adapters/helius-types.js';

const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function leg(o: Partial<WalletTransfer>): WalletTransfer {
  return {
    signature: 'sig', timestamp: 1_700_000_000, direction: 'in', counterparty: 'X',
    mint: SOL_MINT_NORMALIZED, symbol: null, amount: 1, amountRaw: '1', decimals: 9, ...o,
  } as WalletTransfer;
}

describe('detectSwapMisclassifications — ATA-rent OUT is not a swap side', () => {
  it('INITIALIZE_ACCOUNT: mint-into-fresh-ATA (JSOL in) + rent SOL out is NOT a swap', () => {
    // Real tx 5Tmj8FF…: +55.76 JSOL (deposit into new ATA), −0.00203928 SOL (ATA rent).
    const legs = [
      leg({ direction: 'out', mint: SOL_MINT_NORMALIZED, amount: 0.00203928, amountRaw: '2039280' }),
      leg({ direction: 'in', mint: JSOL, amount: 55.764142566, amountRaw: '55764142566' }),
    ];
    const out = detectSwapMisclassifications(legs, new Map([['sig', 'INITIALIZE_ACCOUNT']]));
    expect(out.has('sig')).toBe(false);
  });

  it('INITIALIZE_ACCOUNT: real SOL out (> rent dust) + token in IS a bundled swap', () => {
    const legs = [
      leg({ direction: 'out', mint: SOL_MINT_NORMALIZED, amount: 70, amountRaw: '70000000000' }),
      leg({ direction: 'in', mint: USDC, amount: 5891, amountRaw: '5891000000', decimals: 6 }),
    ];
    const out = detectSwapMisclassifications(legs, new Map([['sig', 'INITIALIZE_ACCOUNT']]));
    expect(out.has('sig')).toBe(true);
  });
});
