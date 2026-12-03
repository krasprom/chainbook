import { describe, it, expect } from 'vitest';
import { isLongTerm, heldDays } from '../src/services/tax-export/jurisdictions/holding-period.js';

describe('holding-period (calendar, >1 year)', () => {
  it('exactly one year is NOT long-term', () => {
    expect(isLongTerm(new Date('2025-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))).toBe(false);
  });
  it('one year + one day IS long-term', () => {
    expect(isLongTerm(new Date('2025-01-01T00:00:00Z'), new Date('2026-01-02T00:00:00Z'))).toBe(true);
  });
  it('leap-year span counts calendar days', () => {
    expect(heldDays(new Date('2024-02-28T00:00:00Z'), new Date('2024-03-01T00:00:00Z'))).toBe(2);
  });
});
