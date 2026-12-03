import { describe, it, expect, beforeEach } from 'vitest';
import {
  prefetchJupiterTokenInfo,
  _resetJupiterVerifiedCacheForTests,
} from '../src/adapters/jupiter-verified.js';

beforeEach(() => _resetJupiterVerifiedCacheForTests());

const mint = (i: number): string => `Mint${String(i).padStart(40, '0')}`;

describe('prefetchJupiterTokenInfo concurrency (DASH-006)', () => {
  it('bounds in-flight requests instead of firing one per mint at once', async () => {
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    const fetchImpl = (async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      calls += 1;
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { ok: true, json: async () => [] } as unknown as Response;
    }) as unknown as typeof fetch;

    const mints = Array.from({ length: 20 }, (_, i) => mint(i));
    const out = await prefetchJupiterTokenInfo(mints, {
      fetchImpl,
      baseUrl: 'http://x',
      now: () => Date.now(),
    });

    expect(out.size).toBe(20); // every mint still resolved
    expect(calls).toBe(20);
    expect(peak).toBeGreaterThan(1); // genuinely concurrent, not serial
    expect(peak).toBeLessThanOrEqual(8); // but bounded
  });
});
