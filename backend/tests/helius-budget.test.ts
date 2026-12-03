/**
 * Global daily Helius credit budget (1.4c). Off by default; armed via
 * HELIUS_DAILY_CREDIT_BUDGET. Once the day's estimated spend reaches the cap,
 * assertHeliusBudget throws so the sync entry short-circuits.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  assertHeliusBudget,
  recordHeliusCredits,
  heliusBudgetState,
  HeliusBudgetExhaustedError,
  _resetHeliusBudgetForTests,
} from '../src/services/helius-budget.js';

afterEach(() => {
  delete process.env['HELIUS_DAILY_CREDIT_BUDGET'];
  _resetHeliusBudgetForTests();
});

describe('helius-budget', () => {
  it('is a no-op when the cap is unset (default)', () => {
    _resetHeliusBudgetForTests();
    recordHeliusCredits(1_000_000);
    expect(() => assertHeliusBudget()).not.toThrow();
    expect(heliusBudgetState().cap).toBe(0);
  });

  it('throws once spend reaches the cap', () => {
    process.env['HELIUS_DAILY_CREDIT_BUDGET'] = '250';
    _resetHeliusBudgetForTests();
    recordHeliusCredits(100);
    expect(() => assertHeliusBudget()).not.toThrow();
    recordHeliusCredits(200); // total 300 >= 250
    expect(() => assertHeliusBudget()).toThrow(HeliusBudgetExhaustedError);
  });

  it('resets at UTC midnight (new day clears spend)', () => {
    process.env['HELIUS_DAILY_CREDIT_BUDGET'] = '100';
    _resetHeliusBudgetForTests();
    const day1 = Date.UTC(2026, 0, 1, 12, 0, 0);
    const day2 = Date.UTC(2026, 0, 2, 1, 0, 0);
    recordHeliusCredits(200, () => day1);
    expect(() => assertHeliusBudget(() => day1)).toThrow();
    // Next UTC day: the window rolls and spend is cleared.
    expect(() => assertHeliusBudget(() => day2)).not.toThrow();
    expect(heliusBudgetState().spent).toBe(0);
  });
});
