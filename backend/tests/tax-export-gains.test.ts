import { describe, it, expect } from 'vitest';
import { filterDisposals, filterCaveatsByPeriod } from '../src/services/tax-export/gains.js';
import type { RealizedLine, Caveat } from '../src/services/tax-export/events.js';

function disp(o: Partial<RealizedLine>): RealizedLine {
  return { walletId: 'wA', mint: 'm', symbol: 'SOL', unitsRaw: 1n, decimals: 9,
    acquiredAt: new Date('2025-01-01T00:00:00Z'), disposedAt: new Date('2025-06-01T00:00:00Z'),
    proceedsUsd: 1, basisUsd: 1, gainUsd: 0, txHash: 's', basisIsZero: false, ...o };
}

describe('filterDisposals (report scope)', () => {
  it('per-wallet: keeps only lines inside [from,to) and in requested wallets', () => {
    const all = [
      disp({ walletId: 'wA', disposedAt: new Date('2025-06-01T00:00:00Z') }),
      disp({ walletId: 'wB', disposedAt: new Date('2025-06-01T00:00:00Z') }),
      disp({ walletId: 'wA', disposedAt: new Date('2024-06-01T00:00:00Z') }),
    ];
    const out = filterDisposals(all, 'per-wallet', { walletIds: ['wA'], from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') });
    expect(out).toHaveLength(1);
    expect(out[0]!.walletId).toBe('wA');
  });
  it('per-person: ignores the wallet filter (pooled lines have walletId=null)', () => {
    const all = [disp({ walletId: null, disposedAt: new Date('2025-06-01T00:00:00Z') })];
    const out = filterDisposals(all, 'per-person', { walletIds: ['wA'], from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') });
    expect(out).toHaveLength(1);
  });
});

describe('filterCaveatsByPeriod', () => {
  const cav = (date: string, kind = 'missing_proceeds'): Caveat => ({ kind, message: 'x', date });

  it('drops caveats whose event date is outside [from,to)', () => {
    const all = [
      cav('2020-12-02T00:00:00Z'), // before the window
      cav('2025-06-01T00:00:00Z'), // inside
      cav('2026-01-01T00:00:00Z'), // == to (exclusive) → dropped
    ];
    const out = filterCaveatsByPeriod(all, { from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') });
    expect(out).toHaveLength(1);
    expect(out[0]!.date).toBe('2025-06-01T00:00:00Z');
  });

  it('passes everything through when no period is set', () => {
    const all = [cav('2020-12-02T00:00:00Z'), cav('2025-06-01T00:00:00Z')];
    expect(filterCaveatsByPeriod(all, {})).toHaveLength(2);
  });

  it('keeps a dateless caveat (cannot place it — never silently drop)', () => {
    const all: Caveat[] = [{ kind: 'ambiguous_symbol', message: 'x' }];
    expect(filterCaveatsByPeriod(all, { from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') })).toHaveLength(1);
  });
});
