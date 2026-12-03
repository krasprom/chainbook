/**
 * Regression: on a busy sync, DefiLlama can 429 every chunk. The sync path runs
 * chunks in parallel and — before this fix — had NO streak abort, so it retried
 * every chunk with backoff (the 429-retry fix), turning one window's price
 * prefetch into 90+ seconds. With many windows this looked like a hung sync.
 *
 * The fix: the parallel sync path honors abortOn429Streak too — once DefiLlama
 * is solidly 429-ing, stop hammering it (prices backfill on a later sync). This
 * test proves the parallel path stops early instead of attempting every chunk.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prefetchPrices } from '../src/adapters/prices.js';

// Exercises the (mocked) network path — opt back into network mode.
let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

describe('prefetchPrices — sync (parallel) path 429 streak abort', () => {
  it('stops attempting new chunks once DefiLlama solidly 429s, on the parallel path', async () => {
    let chunkAttempts = 0;
    const f = (async (): Promise<Response> => {
      chunkAttempts += 1;
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;

    // 40 distinct mints in distinct buckets → 40 chunks if nothing aborts.
    const pairs = Array.from({ length: 40 }, (_, i) => ({
      mint: `Mint${i}1111111111111111111111111111111111111`,
      timestamp: 1_700_000_000 + i * 10_000,
    }));

    // NOTE: abortOn429Streak is intentionally NOT passed — this mirrors the real
    // sync.ts call. The parallel sync path must STILL bail on a solid 429 streak
    // via a built-in default, not hammer all 40 chunks with per-chunk retries.
    const table = await prefetchPrices(pairs, {
      fetchImpl: f,
      now: () => 0,
      recentWindowSeconds: 0,
      priceStore: null,
      bucketSeconds: 300,
      sleepImpl: async () => {}, // no real backoff wait
    });

    // The abort fired (this is the core fix: the parallel path now bails).
    expect(table.rateLimited).toBe(true);
    // Without the abort, all 40 chunks retry: 40 * (1 initial + maxRetries=3) =
    // 160 fetch attempts. The streak-abort must cut that down substantially.
    // (With instant backoff in the test, concurrency races let a few extra
    // chunks start, so we assert the retry blow-up is gone, not an exact count.)
    expect(chunkAttempts).toBeLessThan(80);
  });
});
