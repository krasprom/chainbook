/**
 * W5-1: TTL cache with in-flight de-dup (single-flight). Guards the DeFi
 * adapter cache-stampede fix (HIGH-13).
 */
import { describe, it, expect } from 'vitest';
import { createTtlCache } from '../src/lib/ttl-cache.js';

describe('createTtlCache', () => {
  it('de-dups concurrent misses into a single loader call', async () => {
    let calls = 0;
    const cache = createTtlCache<number>(1000);
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return 42;
    };
    // Five concurrent gets for the same key during the cold window.
    const results = await Promise.all([
      cache.get('k', loader),
      cache.get('k', loader),
      cache.get('k', loader),
      cache.get('k', loader),
      cache.get('k', loader),
    ]);
    expect(results).toEqual([42, 42, 42, 42, 42]);
    expect(calls).toBe(1); // single flight
  });

  it('serves fresh values from cache without re-calling the loader', async () => {
    let calls = 0;
    const cache = createTtlCache<number>(1000);
    const loader = async () => {
      calls += 1;
      return calls;
    };
    expect(await cache.get('k', loader)).toBe(1);
    expect(await cache.get('k', loader)).toBe(1); // cached
    expect(calls).toBe(1);
  });

  it('re-loads after the TTL expires', async () => {
    let nowVal = 0;
    let calls = 0;
    const cache = createTtlCache<number>(100, () => nowVal);
    const loader = async () => {
      calls += 1;
      return calls;
    };
    expect(await cache.get('k', loader)).toBe(1);
    nowVal = 150; // past TTL
    expect(await cache.get('k', loader)).toBe(2);
    expect(calls).toBe(2);
  });

  it('does not cache a rejected loader (next call retries)', async () => {
    let calls = 0;
    const cache = createTtlCache<number>(1000);
    const loader = async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return 7;
    };
    await expect(cache.get('k', loader)).rejects.toThrow('boom');
    expect(await cache.get('k', loader)).toBe(7); // retried, not a cached rejection
    expect(calls).toBe(2);
  });

  it('keys independently', async () => {
    const cache = createTtlCache<string>(1000);
    expect(await cache.get('a', async () => 'A')).toBe('A');
    expect(await cache.get('b', async () => 'B')).toBe('B');
  });
});
