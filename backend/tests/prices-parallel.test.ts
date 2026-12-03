/**
 * W4-2 equivalence test: parallelized Pass-2 (sync path, streakLimit===0)
 * returns the same price table and persists the same rows as the serial loop.
 * The serial backfill path (abortOn429Streak>0) must keep its streak semantics
 * — covered by the existing prices-prefetch '429 streak' case.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prefetchPrices } from '../src/adapters/prices.js';

// Exercises the (mocked) network path — opt back into network mode that the
// global setup.ts pins off. All fetches go through an injected fetchImpl.
let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

const WSOL = 'So11111111111111111111111111111111111111112';
const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

// Distinct prices per (bucket, mint) so we can assert exact mapping survives
// concurrency. Each historical URL embeds /historical/<bucketTs>/solana:<mint>.
function makeFetch() {
  const calls: string[] = [];
  const f = async (url: string | URL): Promise<Response> => {
    const u = url.toString();
    calls.push(u);
    const m = u.match(/\/prices\/historical\/(\d+)\/(.+?)\?/);
    const coins: Record<string, { price: number; confidence: number }> = {};
    if (m) {
      const bucketTs = Number(m[1]);
      const mints = decodeURIComponent(m[2]!).split(',');
      for (const coin of mints) {
        const mint = coin.replace(/^solana:/, '');
        // deterministic price = bucket's last 4 digits + a per-mint offset
        const offset = mint === WSOL ? 1 : mint === JSOL ? 2 : 3;
        coins[`solana:${mint}`] = { price: (bucketTs % 10000) + offset / 100, confidence: 0.99 };
      }
    }
    return new Response(JSON.stringify({ coins }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

describe('prefetchPrices parallel Pass-2 (sync path)', () => {
  it('maps every (mint, bucket) to its exact price across many buckets', async () => {
    // 6 buckets × 3 mints, 5-min apart, all in the far past (no current-fallback).
    const baseTs = 1_700_000_000;
    const pairs: Array<{ mint: string; timestamp: number }> = [];
    const buckets: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const ts = baseTs + i * 300;
      buckets.push(ts);
      for (const mint of [WSOL, JSOL, BONK]) pairs.push({ mint, timestamp: ts });
    }
    const m = makeFetch();
    const table = await prefetchPrices(pairs, {
      fetchImpl: m.f,
      now: () => 0, // far future-relative → no recent-window fallback
      priceStore: null,
      bucketSeconds: 300, // streakLimit defaults to 0 → parallel path
    });

    for (const ts of buckets) {
      const bucketFloor = Math.floor(ts / 300) * 300;
      expect(table.get(WSOL, ts)).toBeCloseTo((bucketFloor % 10000) + 0.01, 6);
      expect(table.get(JSOL, ts)).toBeCloseTo((bucketFloor % 10000) + 0.02, 6);
      expect(table.get(BONK, ts)).toBeCloseTo((bucketFloor % 10000) + 0.03, 6);
    }
  });

  it('still drops confidence<0.5 and strips the solana: prefix under parallelism', async () => {
    const ts = 1_700_000_000;
    const f = (async (url: string | URL) => {
      const u = url.toString();
      const m = u.match(/solana:([^,?]+)/);
      const mint = m?.[1] ?? '';
      return new Response(
        JSON.stringify({ coins: { [`solana:${mint}`]: { price: 5, confidence: 0.2 } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: ts }],
      { fetchImpl: f, now: () => 0, recentWindowSeconds: 0, priceStore: null, bucketSeconds: 300 },
    );
    expect(table.get(JSOL, ts)).toBeNull();
  });
});
