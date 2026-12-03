/**
 * CoinGecko historical fallback — used AFTER DefiLlama for (mint, timestamp)
 * pairs still unpriced. Per-contract (no mint batching) and demo-tier is heavily
 * rate-limited, so it's bounded (maxMints) and silently disabled without a key.
 *
 * market_chart/range returns { prices: [[ms, usd], …] }; we pick the datapoint
 * closest to the target timestamp within a tolerance.
 */
import { describe, it, expect } from 'vitest';
import { fetchCoingeckoHistorical } from '../src/adapters/coingecko.js';

const MINT_A = '8LXr1V8GViQb2eWok4fgo7G1gxN5dxTUuqb7q3QPEmBd';
const MINT_B = '6KacRwrWwondQNaqvkAggaHy7vzyN8XPAo32Z42NDKux';
const TS = 1_717_200_600; // seconds

function rangeResponse(pricePoints: Array<[number, number]>): Response {
  return new Response(JSON.stringify({ prices: pricePoints }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchCoingeckoHistorical', () => {
  it('returns nothing (and makes no request) when no API key is set', async () => {
    let calls = 0;
    const f = (async () => { calls += 1; return rangeResponse([]); }) as unknown as typeof fetch;
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }],
      { apiKey: '', fetchImpl: f },
    );
    expect(calls).toBe(0);
    expect(out.size).toBe(0);
  });

  it('picks the price datapoint closest to the target timestamp', async () => {
    const f = (async () => rangeResponse([
      [(TS - 3600) * 1000, 1.10], // 1h before
      [(TS + 120) * 1000, 1.25],  // 2min after ← closest
      [(TS + 7200) * 1000, 1.40], // 2h after
    ])) as unknown as typeof fetch;
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }],
      { apiKey: 'demo-key', fetchImpl: f, maxHistoryDays: 0 }, // TS is a fixed old date; disable the window
    );
    expect(out.get(MINT_A)).toBeCloseTo(1.25, 4);
  });

  it('honors maxMints — only the first N distinct mints are queried', async () => {
    let calls = 0;
    const f = (async () => { calls += 1; return rangeResponse([[TS * 1000, 2.0]]); }) as unknown as typeof fetch;
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }, { mint: MINT_B, timestamp: TS }],
      { apiKey: 'demo-key', fetchImpl: f, maxMints: 1, maxHistoryDays: 0 },
    );
    expect(calls).toBe(1);         // only one mint queried
    expect(out.size).toBe(1);
    expect(out.has(MINT_A)).toBe(true);
    expect(out.has(MINT_B)).toBe(false);
  });

  it('skips a mint CoinGecko has no data for (empty prices) without throwing', async () => {
    const f = (async () => rangeResponse([])) as unknown as typeof fetch;
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }],
      { apiKey: 'demo-key', fetchImpl: f, maxHistoryDays: 0 },
    );
    expect(out.size).toBe(0);
  });

  it('skips timestamps older than the demo history window WITHOUT a request', async () => {
    let calls = 0;
    const f = (async () => { calls += 1; return rangeResponse([[TS * 1000, 1.0]]); }) as unknown as typeof fetch;
    const nowMs = (TS + 400 * 86400) * 1000; // "now" is 400 days after the target → out of the 365d window
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }],
      { apiKey: 'demo-key', fetchImpl: f, now: () => nowMs, maxHistoryDays: 365 },
    );
    expect(calls).toBe(0); // never hit CoinGecko for an out-of-window date
    expect(out.size).toBe(0);
  });

  it('still queries a recent timestamp inside the demo window', async () => {
    let calls = 0;
    const f = (async () => { calls += 1; return rangeResponse([[TS * 1000, 1.5]]); }) as unknown as typeof fetch;
    const nowMs = (TS + 10 * 86400) * 1000; // 10 days after → inside window
    const out = await fetchCoingeckoHistorical(
      [{ mint: MINT_A, timestamp: TS }],
      { apiKey: 'demo-key', fetchImpl: f, now: () => nowMs, maxHistoryDays: 365 },
    );
    expect(calls).toBe(1);
    expect(out.get(MINT_A)).toBeCloseTo(1.5, 4);
  });
});
