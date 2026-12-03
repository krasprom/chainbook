import { describe, it, expect, beforeEach } from 'vitest';
import { fetchCurrent, _resetCurrentPriceCacheForTests } from '../src/adapters/prices.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
// Non-stable test mints — exercise the live DefiLlama path that's
// short-circuited for USD-pegged stablecoins.
const TOK_A = 'Tok1111111111111111111111111111111111111aaa';
const TOK_B = 'Tok2222222222222222222222222222222222222bbb';
const SOL_MARKER = 'So11111111111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';

function makeFetch(coins: Record<string, { price: number; confidence?: number }>) {
  let calls = 0;
  const f = async (_url: string | URL): Promise<Response> => {
    calls++;
    return new Response(JSON.stringify({ coins }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

beforeEach(() => _resetCurrentPriceCacheForTests());

describe('fetchCurrent', () => {
  it('returns prices for all mints when DefiLlama responds', async () => {
    const m = makeFetch({
      [`solana:${TOK_A}`]: { price: 1.0001, confidence: 0.99 },
      [`solana:${TOK_B}`]: { price: 0.9998, confidence: 0.99 },
    });
    const out = await fetchCurrent([TOK_A, TOK_B], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(TOK_A)).toBeCloseTo(1.0001);
    expect(out.prices.get(TOK_B)).toBeCloseTo(0.9998);
    expect(out.missing).toEqual([]);
  });

  it('maps native SOL marker to wSOL for the DefiLlama key', async () => {
    const m = makeFetch({ [`solana:${WSOL}`]: { price: 173.5, confidence: 0.99 } });
    const out = await fetchCurrent([SOL_MARKER], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(SOL_MARKER)).toBeCloseTo(173.5);
  });

  it('lists mints with no returned price under `missing`', async () => {
    const m = makeFetch({ [`solana:${TOK_A}`]: { price: 5, confidence: 0.99 } });
    const out = await fetchCurrent([TOK_A, TOK_B], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(TOK_A)).toBe(5);
    expect(out.missing).toEqual([TOK_B]);
  });

  it('drops low-confidence prices (<0.5) into `missing`', async () => {
    const m = makeFetch({ [`solana:${TOK_A}`]: { price: 1, confidence: 0.2 } });
    const out = await fetchCurrent([TOK_A], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.has(TOK_A)).toBe(false);
    expect(out.missing).toEqual([TOK_A]);
  });

  it('serves from cache within TTL and avoids a second network call', async () => {
    const m = makeFetch({ [`solana:${TOK_A}`]: { price: 1.23, confidence: 0.99 } });
    const t0 = 1_000_000;
    const r1 = await fetchCurrent([TOK_A], { fetchImpl: m.f, now: () => t0 });
    expect(r1.prices.get(TOK_A)).toBe(1.23);
    expect(m.calls).toBe(1);
    const r2 = await fetchCurrent([TOK_A], { fetchImpl: m.f, now: () => t0 + 60_000 });
    expect(r2.prices.get(TOK_A)).toBe(1.23);
    expect(m.calls).toBe(1); // still 1, served from cache
  });

  it('refetches after TTL expires', async () => {
    const m = makeFetch({ [`solana:${TOK_A}`]: { price: 1, confidence: 0.99 } });
    const t0 = 1_000_000;
    await fetchCurrent([TOK_A], { fetchImpl: m.f, now: () => t0 });
    await fetchCurrent([TOK_A], { fetchImpl: m.f, now: () => t0 + 6 * 60_000 });
    expect(m.calls).toBe(2);
  });

  it('returns empty result when fetch throws (network error)', async () => {
    const f = async () => { throw new Error('network'); };
    const out = await fetchCurrent([TOK_A], {
      fetchImpl: f as unknown as typeof fetch,
      now: () => 0,
    });
    expect(out.prices.size).toBe(0);
    expect(out.missing).toEqual([TOK_A]);
  });

  it('pins USD-pegged stablecoins to $1.00 without calling DefiLlama', async () => {
    const m = makeFetch({
      // DefiLlama would return 0.9998 — but our policy pins to exactly 1.
      [`solana:${USDC}`]: { price: 0.9998, confidence: 0.99 },
      [`solana:${USDT}`]: { price: 1.0002, confidence: 0.99 },
    });
    const out = await fetchCurrent([USDC, USDT], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(USDC)).toBe(1.0);
    expect(out.prices.get(USDT)).toBe(1.0);
    expect(out.missing).toEqual([]);
    // No DefiLlama call should fire — both mints came from the stable map.
    expect(m.calls).toBe(0);
  });
});
