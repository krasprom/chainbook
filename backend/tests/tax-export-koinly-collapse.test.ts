import { describe, it, expect } from 'vitest';
import { buildTaxEvents, type LedgerRow } from '../src/services/tax-export/extract.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
function row(over: Partial<LedgerRow>): LedgerRow {
  return {
    signature: 'sig1', blockTime: new Date('2026-03-01T10:00:00Z'),
    direction: 'in', fromAddress: 'FROM', toAddress: 'TO',
    mint: USDC, symbol: 'USDC', amount: '100', amountRaw: '100000000',
    priceUsd: '1', decimals: 6, walletId: 'wA',
    type: 'TRANSFER', isSpam: false, isBlocked: false, visible: true,
    isRentOverhead: false, ...over,
  };
}

describe('koinly global netting (no regression)', () => {
  it('a same-signature self-transfer (out wA + in wB) nets to zero', () => {
    const { events } = buildTaxEvents([
      row({ signature: 's', direction: 'out', walletId: 'wA', toAddress: 'wB-ata' }),
      row({ signature: 's', direction: 'in', walletId: 'wB', fromAddress: 'wA-ata' }),
    ]);
    expect(events).toHaveLength(0);
  });
});
