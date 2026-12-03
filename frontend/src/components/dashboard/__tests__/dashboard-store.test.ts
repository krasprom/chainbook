import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDashboardStore, DASHBOARD_STORAGE_KEY } from '@/stores/dashboard';
import { DEFAULT_MINT, USDC_MINT } from '@/lib/dashboard-defaults';

vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(async () => ({
      holdings: [], totals: { totalUsd: 0, holdingsCount: 0 },
      priceErrors: [], pricedAt: new Date().toISOString(),
    })),
  },
  ApiHttpError: class {},
}));

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

describe('dashboard store', () => {
  it('starts with default filters', () => {
    const s = useDashboardStore();
    expect(s.filters.metric).toBe('holdings');
    expect(s.filters.mints).toEqual([DEFAULT_MINT]);
    expect(s.filters.walletIds).toBeNull();
    expect(s.filters.customFrom).toBeNull();
    expect(s.filters.customTo).toBeNull();
  });

  it('persists filters to localStorage', async () => {
    const s = useDashboardStore();
    s.setMints([USDC_MINT]);
    await new Promise((r) => setTimeout(r, 0));
    const raw = localStorage.getItem(DASHBOARD_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).mints).toEqual([USDC_MINT]);
  });

  it('hydrates from localStorage on init', () => {
    localStorage.setItem(
      DASHBOARD_STORAGE_KEY,
      JSON.stringify({ mints: [USDC_MINT, DEFAULT_MINT], customFrom: '2026-01-01' }),
    );
    setActivePinia(createPinia());
    const s = useDashboardStore();
    expect(s.filters.mints).toEqual([USDC_MINT, DEFAULT_MINT]);
    expect(s.filters.customFrom).toBe('2026-01-01');
  });

  it('caps stored mints at 2', () => {
    localStorage.setItem(
      DASHBOARD_STORAGE_KEY,
      JSON.stringify({ mints: [USDC_MINT, DEFAULT_MINT, 'extra'] }),
    );
    setActivePinia(createPinia());
    const s = useDashboardStore();
    expect(s.filters.mints).toHaveLength(2);
  });

  it('migrates v2 single-mint storage to v3 [mint]', () => {
    localStorage.setItem(
      'chainbook.dashboard.filters.v2',
      JSON.stringify({ mint: USDC_MINT, customFrom: '2026-01-01' }),
    );
    setActivePinia(createPinia());
    const s = useDashboardStore();
    expect(s.filters.mints).toEqual([USDC_MINT]);
    expect(s.filters.customFrom).toBe('2026-01-01');
  });

  it('setMints caps at 2 and rejects empty', () => {
    const s = useDashboardStore();
    s.setMints([USDC_MINT, DEFAULT_MINT, 'extra']);
    expect(s.filters.mints).toEqual([USDC_MINT, DEFAULT_MINT]);
    s.setMints([]); // ignored
    expect(s.filters.mints).toEqual([USDC_MINT, DEFAULT_MINT]);
  });

  it('reset() restores defaults and clears storage', () => {
    const s = useDashboardStore();
    s.setMints([USDC_MINT]);
    s.reset();
    expect(s.filters.mints).toEqual([DEFAULT_MINT]);
    expect(localStorage.getItem(DASHBOARD_STORAGE_KEY)).toBeNull();
  });
});
