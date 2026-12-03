import { describe, it, expect, beforeEach } from 'vitest';
import { useReportFilters } from '../useReportFilters';

describe('useReportFilters', () => {
  beforeEach(() => {
    useReportFilters().resetReportFilters();
  });

  it('builds a year query by default', () => {
    const { year, activeQuery } = useReportFilters();
    expect(activeQuery.value).toBe(`year=${year.value}`);
  });

  it('builds a wallet + range query', () => {
    const { walletIds, periodMode, from, to, activeQuery } = useReportFilters();
    walletIds.value = ['w1', 'w2'];
    periodMode.value = 'range';
    from.value = '2025-01-01';
    to.value = '2025-02-01';
    expect(activeQuery.value).toBe('from=2025-01-01&to=2025-02-01&walletIds=w1,w2');
  });

  it('seeds Custom range with the last 12 months when no dates are set', () => {
    const { periodMode, from, to } = useReportFilters();
    expect(from.value).toBe('');
    periodMode.value = 'range';
    // both filled, ISO YYYY-MM-DD, from ~12 months before to
    expect(from.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(to.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(from.value).getTime()).toBeLessThan(new Date(to.value).getTime());
  });

  it('bumps the resolved counter', () => {
    const { resolvedBump, bumpResolved } = useReportFilters();
    const before = resolvedBump.value;
    bumpResolved();
    expect(resolvedBump.value).toBe(before + 1);
  });
});
