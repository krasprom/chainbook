import { describe, it, expect } from 'vitest';
import { us8949 } from '../src/services/tax-export/jurisdictions/us-8949.js';
import type { RealizedLine } from '../src/services/tax-export/events.js';

const HEADER = ['Description', 'Date Acquired', 'Date Sold', 'Proceeds (USD)', 'Cost Basis (USD)', 'Gain/Loss (USD)', 'Term', '8949 Box', 'TxHash'];
function line(o: Partial<RealizedLine>): RealizedLine {
  return { walletId: 'wA', mint: 'm', symbol: 'SOL', unitsRaw: 1500000000n, decimals: 9,
    acquiredAt: new Date('2025-01-01T00:00:00Z'), disposedAt: new Date('2025-06-01T00:00:00Z'),
    proceedsUsd: 150, basisUsd: 100, gainUsd: 50, txHash: 'sig', basisIsZero: false, ...o };
}

describe('us-8949 formatter', () => {
  it('emits the fixed header', () => { expect(us8949.build([]).columns).toEqual(HEADER); });
  it('short-term within a year => Short / box I', () => {
    expect(us8949.build([line({})]).rows[0]).toEqual(['1.5 SOL', '2025-01-01', '2025-06-01', '150.00', '100.00', '50.00', 'Short', 'I', 'sig']);
  });
  it('held >1y => Long / box L', () => {
    const r = us8949.build([line({ disposedAt: new Date('2026-06-01T00:00:00Z') })]).rows[0]!;
    expect(r[6]).toBe('Long'); expect(r[7]).toBe('L');
  });

  describe('opt-in Wallet column', () => {
    const labels = new Map([['wA', 'Main'], ['wB', 'Cold storage']]);
    it('prepends a Wallet header when enabled', () => {
      expect(us8949.build([], { walletColumn: { labels } }).columns).toEqual(['Wallet', ...HEADER]);
    });
    it('resolves walletId to its label as the first cell', () => {
      const r = us8949.build([line({ walletId: 'wB' })], { walletColumn: { labels } }).rows[0]!;
      expect(r[0]).toBe('Cold storage');
      expect(r.slice(1)).toEqual(['1.5 SOL', '2025-01-01', '2025-06-01', '150.00', '100.00', '50.00', 'Short', 'I', 'sig']);
    });
    it('falls back to the raw id for an unknown wallet, and "—" for null', () => {
      expect(us8949.build([line({ walletId: 'wZ' })], { walletColumn: { labels } }).rows[0]![0]).toBe('wZ');
      expect(us8949.build([line({ walletId: null })], { walletColumn: { labels } }).rows[0]![0]).toBe('—');
    });
    it('groups rows by wallet label first', () => {
      const rows = us8949.build([
        line({ walletId: 'wB', txHash: 's2' }),
        line({ walletId: 'wA', txHash: 's1' }),
      ], { walletColumn: { labels } }).rows;
      expect(rows.map((r) => r[0])).toEqual(['Cold storage', 'Main']);
    });
    it('omits the column when no opts are passed', () => {
      expect(us8949.build([line({})]).columns).toEqual(HEADER);
    });
  });
});
