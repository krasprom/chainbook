import { describe, it, expect } from 'vitest';
import { ukSa108 } from '../src/services/tax-export/jurisdictions/uk-sa108.js';
import type { RealizedLine } from '../src/services/tax-export/events.js';

function line(o: Partial<RealizedLine>): RealizedLine {
  return { walletId: null, mint: 'M', symbol: 'SOL', unitsRaw: 1000000000n, decimals: 9,
    acquiredAt: new Date('2025-06-01T00:00:00Z'), disposedAt: new Date('2025-06-01T00:00:00Z'),
    proceedsUsd: 300, basisUsd: 150, gainUsd: 150, txHash: 'sig1', basisIsZero: false,
    matchRule: 'section-104', ...o };
}

describe('uk-sa108 formatter', () => {
  it('is enabled with per-person scope and section104 matcher', () => {
    expect(ukSa108.jurisdiction.enabled).toBe(true);
    expect(ukSa108.scope).toBe('per-person');
    expect(ukSa108.matcher).toBe('section104');
  });

  it('renders per-disposal rows with a Matching Rule column', () => {
    const { columns, rows } = ukSa108.build([line({})]);
    expect(columns).toEqual([
      'Asset', 'Disposal Date', 'Quantity', 'Proceeds (USD)', 'Allowable Cost (USD)',
      'Gain/Loss (USD)', 'Matching Rule', 'TxHash',
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(['SOL', '2025-06-01', '1', '300.00', '150.00', '150.00', 'section-104', 'sig1']);
  });

  it('sorts by disposal date then txHash', () => {
    const { rows } = ukSa108.build([
      line({ txHash: 'b', disposedAt: new Date('2025-07-01T00:00:00Z') }),
      line({ txHash: 'a', disposedAt: new Date('2025-06-01T00:00:00Z') }),
    ]);
    expect(rows.map((r) => r[7])).toEqual(['a', 'b']);
  });
});
