/**
 * Backfill path (streakLimit > 0, i.e. abortOn429Streak set) MUST ride out a
 * transient DefiLlama 429 with a bounded backoff, then succeed — unlike the sync
 * path, which returns immediately (see prices-retry.test.ts).
 *
 * Why the difference: the reports "Pull all missing prices" backfill is not on
 * the hot sync path, so a few short waits are fine and let tokens DefiLlama DOES
 * have (JSOL etc.) actually get priced instead of being dropped the instant the
 * free tier throttles. The wait is capped (never honors DefiLlama's absurd
 * multi-thousand-second Retry-After) and retries are bounded, so a hard-down
 * DefiLlama still bails via the streak abort rather than blocking for ~49 min.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prefetchPrices } from '../src/adapters/prices.js';

const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';

let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

function priced(): Response {
  return new Response(
    JSON.stringify({ coins: { [`solana:${JSOL}`]: { price: 104.5, timestamp: 1_700_000_000, confidence: 0.99 } } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('prefetchPrices — backfill path rides out transient 429', () => {
  it('retries a 429 with a capped backoff and eventually gets the price', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    // 429 twice (with a huge Retry-After), then a real price.
    const f = (async (): Promise<Response> => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '2959' } });
      }
      return priced();
    }) as unknown as typeof fetch;

    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: 1_700_000_000 }],
      {
        fetchImpl: f,
        now: () => 0,
        recentWindowSeconds: 0,
        priceStore: null,
        bucketSeconds: 300,
        abortOn429Streak: 5,          // ← backfill path
        sleepImpl: async (ms: number) => { sleeps.push(ms); },
      },
    );

    expect(attempts).toBe(3);                       // 2 retries then success
    expect(sleeps).toHaveLength(2);                 // slept before each retry
    expect(sleeps.every((ms) => ms <= 15_000)).toBe(true); // capped — never the 2959s Retry-After
    expect(table.get(JSOL, 1_700_000_000)).toBeCloseTo(104.5, 3);
  });

  it('gives up a chunk after the retry budget, feeding the streak abort', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const f = (async (): Promise<Response> => {
      attempts += 1;
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '2959' } });
    }) as unknown as typeof fetch;

    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: 1_700_000_000 }],
      {
        fetchImpl: f,
        now: () => 0,
        recentWindowSeconds: 0,
        priceStore: null,
        bucketSeconds: 300,
        // Streak limit 1: exhausting one chunk's retry budget returns '429',
        // which is a streak of 1 → abort fires, so rateLimited flips true.
        abortOn429Streak: 1,
        sleepImpl: async (ms: number) => { sleeps.push(ms); },
      },
    );

    // One chunk, retried up to 3 times = 1 + 3 attempts, then gives up.
    expect(attempts).toBe(4);
    expect(sleeps).toHaveLength(3);
    expect(table.get(JSOL, 1_700_000_000)).toBeNull();
    expect(table.rateLimited).toBe(true);
  });
});
