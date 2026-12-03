/**
 * Sync-path (streakLimit===0) must NOT retry a 429. DefiLlama's free tier
 * rate-limits our IP with a huge Retry-After (observed 2959s ≈ 49 min), so
 * retrying within one sync is pointless and — multiplied across chunks and
 * concurrency — stalled the whole sync for minutes, so it never reached the
 * final SWAP-classification pass (all types stayed TRANSFER). A 429 now returns
 * immediately; the caller's streak abort bails fast and the price backfill /
 * next sync fills the gap once the limit clears.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prefetchPrices } from '../src/adapters/prices.js';

const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';

// This file exercises the (mocked) network path of the price adapter, so it
// opts back into network mode that the global setup.ts pins off. All fetches
// here go through an injected fetchImpl — no real DefiLlama call is made.
let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

describe('prefetchPrices — sync-path does NOT retry 429', () => {
  it('returns immediately on a 429 — one attempt, no backoff sleep, price null', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const f = (async (): Promise<Response> => {
      attempts += 1;
      return new Response('rate limited', {
        status: 429,
        // A huge Retry-After like DefiLlama sends — must NOT be honored on sync.
        headers: { 'retry-after': '2959' },
      });
    }) as unknown as typeof fetch;

    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: 1_700_000_000 }],
      {
        fetchImpl: f,
        now: () => 0,
        recentWindowSeconds: 0,
        priceStore: null,
        bucketSeconds: 300,
        sleepImpl: async (ms: number) => { sleeps.push(ms); },
      },
    );

    expect(attempts).toBe(1);              // no retry — single hit
    expect(sleeps).toHaveLength(0);        // never slept on Retry-After
    expect(table.get(JSOL, 1_700_000_000)).toBeNull(); // price absent, filled later
  });

  it('skips ALL network when networkEnabled=false (test isolation seam)', async () => {
    let attempts = 0;
    const f = (async (): Promise<Response> => {
      attempts += 1;
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;

    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: 1_700_000_000 }],
      {
        fetchImpl: f,
        now: () => 0,
        recentWindowSeconds: 0,
        priceStore: null,
        bucketSeconds: 300,
        networkEnabled: false,
      },
    );

    expect(attempts).toBe(0); // no network at all — fast, deterministic
    expect(table.get(JSOL, 1_700_000_000)).toBeNull();
  });
});
