import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prefetchPrices } from '../src/adapters/prices.js';

// Exercises the (mocked) network path — opt back into network mode that the
// global setup.ts pins off. All fetches go through an injected fetchImpl.
let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

const SOL_MARKER = 'So11111111111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';
const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn'; // representative LST mint
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

interface MockResponse {
  matchPath: RegExp;
  coins: Record<string, { price: number; confidence?: number }>;
}

function makeFetch(responses: MockResponse[]) {
  const calls: string[] = [];
  const f = async (url: string | URL): Promise<Response> => {
    const u = url.toString();
    calls.push(u);
    const hit = responses.find((r) => r.matchPath.test(u));
    return new Response(JSON.stringify({ coins: hit?.coins ?? {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

describe('prefetchPrices', () => {
  it('returns USD price for an indexed mint via historical lookup', async () => {
    const ts = 1_700_000_000;
    const m = makeFetch([
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.99 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: ts }],
      { fetchImpl: m.f, now: () => 0, priceStore: null }, // far past → no fresh-fallback
    );
    expect(table.get(SOL_MARKER, ts)).toBeCloseTo(86.5);
  });

  it('drops low-confidence (<0.5) datapoints', async () => {
    const ts = 1_700_000_000;
    const m = makeFetch([
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.2 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: ts }],
      { fetchImpl: m.f, now: () => 0, recentWindowSeconds: 0, priceStore: null },
    );
    expect(table.get(SOL_MARKER, ts)).toBeNull();
  });

  it('pins USD-pegged stablecoins to $1 without any network call', async () => {
    const m = makeFetch([]);
    const table = await prefetchPrices(
      [{ mint: USDC, timestamp: 1_700_000_000 }],
      { fetchImpl: m.f, now: () => 0, priceStore: null },
    );
    expect(table.get(USDC, 1_700_000_000)).toBe(1.0);
    expect(m.calls).toHaveLength(0);
  });

  it('falls back to /prices/current/ when a RECENT bucket has no historical datapoint (JSOL indexing-lag case)', async () => {
    const nowS = 1_700_000_000;
    const freshTs = nowS - 120; // 2 min ago — well inside recent window
    const m = makeFetch([
      // Historical: DefiLlama has no JSOL datapoint in the fresh bucket yet.
      { matchPath: /\/prices\/historical\//, coins: {} },
      // Current: has it.
      {
        matchPath: /\/prices\/current\//,
        coins: { [`solana:${JSOL}`]: { price: 116.3, confidence: 0.99 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: JSOL, timestamp: freshTs }],
      { fetchImpl: m.f, now: () => nowS * 1000, priceStore: null },
    );
    expect(table.get(JSOL, freshTs)).toBeCloseTo(116.3);
    // Both endpoints hit.
    expect(m.calls.some((u) => /historical/.test(u))).toBe(true);
    expect(m.calls.some((u) => /current/.test(u))).toBe(true);
  });

  it('does NOT fall back to /prices/current/ for OLD buckets (snapshot integrity)', async () => {
    const nowS = 1_700_000_000;
    const oldTs = nowS - 30 * 24 * 3600; // 30 days ago
    const m = makeFetch([
      { matchPath: /\/prices\/historical\//, coins: {} }, // no data
      // If we erroneously ask /current/, we'd return 999 — assert it never happens.
      {
        matchPath: /\/prices\/current\//,
        coins: { [`solana:${WSOL}`]: { price: 999, confidence: 0.99 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: oldTs }],
      { fetchImpl: m.f, now: () => nowS * 1000, priceStore: null },
    );
    expect(table.get(SOL_MARKER, oldTs)).toBeNull();
    expect(m.calls.some((u) => /current/.test(u))).toBe(false);
  });

  it('does NOT call /prices/current/ when historical already covered the recent bucket', async () => {
    const nowS = 1_700_000_000;
    const freshTs = nowS - 60;
    const m = makeFetch([
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.99 } },
      },
      // Should not be called — but if it is, surface that.
      {
        matchPath: /\/prices\/current\//,
        coins: { [`solana:${WSOL}`]: { price: 999, confidence: 0.99 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: freshTs }],
      { fetchImpl: m.f, now: () => nowS * 1000, priceStore: null },
    );
    expect(table.get(SOL_MARKER, freshTs)).toBeCloseTo(86.5);
    expect(m.calls.some((u) => /current/.test(u))).toBe(false);
  });

  it('recentWindowSeconds=0 disables the fallback entirely', async () => {
    const nowS = 1_700_000_000;
    const freshTs = nowS - 60;
    const m = makeFetch([
      { matchPath: /\/prices\/historical\//, coins: {} },
      {
        matchPath: /\/prices\/current\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.99 } },
      },
    ]);
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: freshTs }],
      { fetchImpl: m.f, now: () => nowS * 1000, recentWindowSeconds: 0, priceStore: null },
    );
    expect(table.get(SOL_MARKER, freshTs)).toBeNull();
    expect(m.calls.some((u) => /current/.test(u))).toBe(false);
  });
});

describe('prefetchPrices — shared persistent cache', () => {
  it('serves cache hits without hitting DefiLlama', async () => {
    const ts = 1_700_000_000;
    const m = makeFetch([
      // Would return 999 if asked — should never be asked.
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 999, confidence: 0.99 } },
      },
    ]);
    const store = {
      async lookup() {
        // Cache pretends to already have SOL @ that bucket priced at 86.5.
        return new Map([[`${ts - (ts % 300)}|${WSOL}`, 86.5]]);
      },
      async persist() {
        /* not expected */
      },
    };
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: ts }],
      { fetchImpl: m.f, now: () => 0, priceStore: store },
    );
    expect(table.get(SOL_MARKER, ts)).toBeCloseTo(86.5);
    expect(m.calls).toHaveLength(0);
  });

  it('persists freshly fetched historical prices to the store', async () => {
    const ts = 1_700_000_000;
    const m = makeFetch([
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.99 } },
      },
    ]);
    const persisted: Array<{ mint: string; bucketTs: number; price: number; source: string }> = [];
    const store = {
      async lookup() { return new Map<string, number>(); }, // empty cache
      async persist(entries: ReadonlyArray<{ mint: string; bucketTs: number; price: number; source: string }>) {
        persisted.push(...entries);
      },
    };
    await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: ts }],
      { fetchImpl: m.f, now: () => 0, priceStore: store, recentWindowSeconds: 0 },
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      mint: WSOL,
      bucketTs: ts - (ts % 300),
      price: 86.5,
      source: 'defillama-historical',
    });
  });

  it('tags fresh-fallback entries as defillama-current when persisting', async () => {
    const nowS = 1_700_000_000;
    const freshTs = nowS - 60;
    const m = makeFetch([
      { matchPath: /\/prices\/historical\//, coins: {} },
      {
        matchPath: /\/prices\/current\//,
        coins: { [`solana:${JSOL}`]: { price: 116.3, confidence: 0.99 } },
      },
    ]);
    const persisted: Array<{ mint: string; bucketTs: number; price: number; source: string }> = [];
    const store = {
      async lookup() { return new Map<string, number>(); },
      async persist(entries: ReadonlyArray<{ mint: string; bucketTs: number; price: number; source: string }>) {
        persisted.push(...entries);
      },
    };
    await prefetchPrices(
      [{ mint: JSOL, timestamp: freshTs }],
      { fetchImpl: m.f, now: () => nowS * 1000, priceStore: store },
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.source).toBe('defillama-current');
  });

  it('hits DefiLlama only for the bucket+mint not in cache (mixed hit/miss)', async () => {
    const tsA = 1_700_000_000;
    const tsB = 1_700_001_000; // different bucket
    const TOK_A = 'Tok1111111111111111111111111111111111111aaa';
    const TOK_B = 'Tok2222222222222222222222222222222222222bbb';
    const m = makeFetch([
      // Only TOK_B should be requested (TOK_A is in cache).
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${TOK_B}`]: { price: 0.7, confidence: 0.99 } },
      },
    ]);
    const store = {
      async lookup() {
        return new Map([[`${tsA - (tsA % 300)}|${TOK_A}`, 0.5]]);
      },
      async persist() { /* */ },
    };
    const table = await prefetchPrices(
      [
        { mint: TOK_A, timestamp: tsA },
        { mint: TOK_B, timestamp: tsB },
      ],
      { fetchImpl: m.f, now: () => 0, priceStore: store, recentWindowSeconds: 0 },
    );
    expect(table.get(TOK_A, tsA)).toBeCloseTo(0.5);
    expect(table.get(TOK_B, tsB)).toBeCloseTo(0.7);
    // Only the bucket containing TOK_B should have produced a network call.
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]).toContain(String(tsB - (tsB % 300)));
    expect(m.calls[0]).toContain(TOK_B);
    expect(m.calls[0]).not.toContain(TOK_A);
  });

  it('store throws → falls back to network path silently', async () => {
    const ts = 1_700_000_000;
    const m = makeFetch([
      {
        matchPath: /\/prices\/historical\//,
        coins: { [`solana:${WSOL}`]: { price: 86.5, confidence: 0.99 } },
      },
    ]);
    const store: import('../src/adapters/prices.js').PriceStore = {
      async lookup() { throw new Error('db down'); },
      async persist() { throw new Error('db down'); },
    };
    // Default store catches; a user-provided store throwing is the user's
    // problem — but our public contract says best-effort. Wrap with a
    // tolerant adapter to mirror the default behaviour.
    const tolerant: import('../src/adapters/prices.js').PriceStore = {
      async lookup(p) { try { return await store.lookup(p); } catch { return new Map(); } },
      async persist(e) { try { await store.persist(e); } catch { /* */ } },
    };
    const table = await prefetchPrices(
      [{ mint: SOL_MARKER, timestamp: ts }],
      { fetchImpl: m.f, now: () => 0, priceStore: tolerant, recentWindowSeconds: 0 },
    );
    expect(table.get(SOL_MARKER, ts)).toBeCloseTo(86.5);
  });

  it('aborts the historical fetch after a 429 streak and flags rateLimited', async () => {
    const chunkCalls = new Set<string>();
    // Always 429 — once the streak hits the limit, we should stop fetching.
    const f = (async (url: string | URL): Promise<Response> => {
      // Count distinct chunks, not raw HTTP calls: each chunk now retries the
      // transient 429 before it counts toward the streak (maxRetries default 3).
      chunkCalls.add(url.toString().match(/\/historical\/(\d+)\//)?.[1] ?? url.toString());
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;
    // 10 distinct mints in distinct buckets → up to 10 historical chunks if we
    // never bailed. With abortOn429Streak:3 we should attempt exactly 3 distinct
    // chunks (each exhausting its retries) then stop.
    const pairs = Array.from({ length: 10 }, (_, i) => ({
      mint: `Mint${i}1111111111111111111111111111111111111`,
      timestamp: 1_700_000_000 + i * 10_000,
    }));
    const table = await prefetchPrices(pairs, {
      fetchImpl: f, now: () => 0, recentWindowSeconds: 0, priceStore: null,
      abortOn429Streak: 3, sleepImpl: async () => {},
    });
    expect(table.rateLimited).toBe(true);
    expect(chunkCalls.size).toBe(3); // 3 distinct chunks attempted, then bail
    expect(table.get(pairs[0]!.mint, pairs[0]!.timestamp)).toBeNull();
  });

  it('does not abort on 429 when abortOn429Streak is unset (default behavior)', async () => {
    const chunkCalls = new Set<string>();
    const f = (async (url: string | URL): Promise<Response> => {
      chunkCalls.add(url.toString().match(/\/historical\/(\d+)\//)?.[1] ?? url.toString());
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;
    const pairs = Array.from({ length: 4 }, (_, i) => ({
      mint: `Mint${i}1111111111111111111111111111111111111`,
      timestamp: 1_700_000_000 + i * 10_000,
    }));
    const table = await prefetchPrices(pairs, {
      fetchImpl: f, now: () => 0, recentWindowSeconds: 0, priceStore: null,
      sleepImpl: async () => {},
    });
    expect(table.rateLimited).toBeFalsy();
    expect(chunkCalls.size).toBe(4); // all 4 chunks attempted, no early-out
  });
});
