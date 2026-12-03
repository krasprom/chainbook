import { describe, it, expect } from 'vitest';
import { deAnlageSo } from '../src/services/tax-export/jurisdictions/de-anlage-so.js';
import type { RealizedLine } from '../src/services/tax-export/events.js';

const HEADER = ['Bezeichnung', 'Anschaffungsdatum', 'Veräußerungsdatum', 'Haltedauer (Tage)', 'Erlös (USD)', 'Anschaffungskosten (USD)', 'Gewinn/Verlust (USD)', 'steuerfrei (§23)', 'TxHash'];
function line(o: Partial<RealizedLine>): RealizedLine {
  return { walletId: null, mint: 'm', symbol: 'SOL', unitsRaw: 1000000000n, decimals: 9,
    acquiredAt: new Date('2025-01-01T00:00:00Z'), disposedAt: new Date('2025-06-01T00:00:00Z'),
    proceedsUsd: 150, basisUsd: 100, gainUsd: 50, txHash: 'sig', basisIsZero: false, ...o };
}

describe('de-anlage-so formatter', () => {
  it('emits the German header', () => { expect(deAnlageSo.build([]).columns).toEqual(HEADER); });
  it('held <=1y is steuerpflichtig (nein)', () => {
    expect(deAnlageSo.build([line({})]).rows[0]![7]).toBe('nein');
  });
  it('held >1y is steuerfrei (ja)', () => {
    expect(deAnlageSo.build([line({ disposedAt: new Date('2026-06-01T00:00:00Z') })]).rows[0]![7]).toBe('ja');
  });
  it('scope is per-person', () => { expect(deAnlageSo.scope).toBe('per-person'); });
});
