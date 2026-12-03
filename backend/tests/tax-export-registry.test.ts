import { describe, it, expect } from 'vitest';
import { getFormatter, GAINS_FORMATTERS } from '../src/services/tax-export/formats/registry.js';

describe('jurisdiction registry', () => {
  it('lists US + DE + UK as enabled, CH as disabled', () => {
    const byId = Object.fromEntries(GAINS_FORMATTERS.map((f) => [f.jurisdiction.id, f.jurisdiction.enabled]));
    expect(byId).toMatchObject({ us: true, de: true, uk: true, ch: false });
  });
  it('us-8949 is per-wallet, de-anlage-so is per-person', () => {
    expect(getFormatter('us-8949')!.pipeline).toBe('gains');
    expect((getFormatter('us-8949') as any).scope).toBe('per-wallet');
    expect((getFormatter('de-anlage-so') as any).scope).toBe('per-person');
  });
});
