/**
 * Regression: the "Pull all" bulk price-backfill button vanished from the CSV
 * Import card. Commit cbd1c8c moved it out of the card's own filter row with the
 * intent of putting it in the metric row (see CaveatDetailTable's comment
 * "Bulk 'Pull all' lives in the parent card's metric row now"), but the button
 * was never re-added — so users lost the ability to backfill ALL missing prices
 * at once. This asserts the button is present when there are missing-price
 * caveats, and calls the bulk endpoint when clicked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

// Mock the api client so mounting doesn't hit the network. The card probes
// /api/reports/export?...&caveats=1 on mount → return two no_price caveats.
const posted: Array<{ url: string; body: unknown }> = [];
vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(async () => ({
      caveats: [
        { kind: 'no_price', message: 'm1', txHash: 'sigA', mint: 'MintA', symbol: 'AAA', resolvable: true, date: '2026-06-01T00:00:00Z' },
        { kind: 'no_price', message: 'm2', txHash: 'sigB', mint: 'MintB', symbol: 'BBB', resolvable: true, date: '2026-06-02T00:00:00Z' },
      ],
    })),
    post: vi.fn(async (url: string, body: unknown) => {
      posted.push({ url, body });
      // resolve-prices batch endpoint shape
      return { priced: 2, noPrice: 0, total: 2, rateLimited: false };
    }),
  },
}));

import TransactionExportCard from '@/components/reports/TransactionExportCard.vue';

beforeEach(() => { posted.length = 0; });

function findPullAll(wrap: ReturnType<typeof mount>) {
  return wrap.findAll('button').find((b) => /pull all/i.test(b.text()));
}

describe('TransactionExportCard — Pull all missing prices', () => {
  it('renders a "Pull all" button when there are missing-price rows', async () => {
    const wrap = mount(TransactionExportCard);
    await flushPromises();
    expect(findPullAll(wrap)).toBeTruthy();
  });

  it('clicking "Pull all" calls the bulk resolve endpoint', async () => {
    const wrap = mount(TransactionExportCard);
    await flushPromises();
    const btn = findPullAll(wrap)!;
    await btn.trigger('click');
    await flushPromises();
    expect(posted.some((p) => p.url === '/api/reports/resolve-prices')).toBe(true);
  });
});
