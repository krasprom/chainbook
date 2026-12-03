/**
 * The transfers ledger date filter is upper-bounded with `blockTime <= dateTo`.
 * The frontend sends date-only strings (DateRangePicker emits
 * `toISOString().slice(0,10)`, e.g. "2026-06-30"). `new Date("2026-06-30")` is
 * midnight UTC, so `<= 2026-06-30T00:00:00Z` excluded EVERY transaction on
 * June 30 — a user selecting "up to the 30th" silently lost the whole last day
 * (observed: 355.74 JSOL for June collapsed to 334.54, dropping June-30 legs).
 *
 * `optionalDateQuery(value, name, { endOfDayIfDateOnly: true })` snaps a
 * date-only upper bound to 23:59:59.999 UTC so the last day is inclusive. A
 * full timestamp is left exact; dateFrom (no option) is unaffected.
 */
import { describe, it, expect } from 'vitest';
import { optionalDateQuery } from '../src/lib/validation.js';

describe('optionalDateQuery endOfDayIfDateOnly', () => {
  it('snaps a date-only upper bound to end-of-day UTC', () => {
    const d = optionalDateQuery('2026-06-30', 'dateTo', { endOfDayIfDateOnly: true });
    expect(d?.toISOString()).toBe('2026-06-30T23:59:59.999Z');
  });

  it('leaves a full timestamp exact even with the option', () => {
    const d = optionalDateQuery('2026-06-30T12:34:56.000Z', 'dateTo', { endOfDayIfDateOnly: true });
    expect(d?.toISOString()).toBe('2026-06-30T12:34:56.000Z');
  });

  it('without the option a date-only value stays at midnight (dateFrom behaviour)', () => {
    const d = optionalDateQuery('2026-06-01', 'dateFrom');
    expect(d?.toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });

  it('still returns undefined for empty / absent', () => {
    expect(optionalDateQuery(undefined, 'dateTo', { endOfDayIfDateOnly: true })).toBeUndefined();
    expect(optionalDateQuery('', 'dateTo', { endOfDayIfDateOnly: true })).toBeUndefined();
  });

  it('still throws on an unparseable value', () => {
    expect(() => optionalDateQuery('not-a-date', 'dateTo', { endOfDayIfDateOnly: true })).toThrow();
  });
});
