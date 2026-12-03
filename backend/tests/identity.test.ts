import { describe, it, expect, beforeEach } from 'vitest';
import {
  resolveIdentities,
  _resetIdentityCacheForTests,
} from '../src/services/identity.js';

const A = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const B = '5tzFkiKscXHK5ZXCGbXbH4PJJjmpAj7yjt4hN8Hp7zqU';
const C = 'CExAddR1111111111111111111111111111111111111';

beforeEach(() => _resetIdentityCacheForTests());

describe('resolveIdentities', () => {
  it('returns records for addresses Helius identifies', async () => {
    const out = await resolveIdentities([A, B], {
      fetchBatch: async () => [
        { address: A, type: 'exchange', name: 'Coinbase 5', category: 'Centralized Exchange' },
        { address: B, type: 'unknown' },
      ],
      now: () => 0,
    });
    expect(out.get(A)?.name).toBe('Coinbase 5');
    expect(out.get(A)?.category).toBe('Centralized Exchange');
    expect(out.has(B)).toBe(false); // unknown → not in result
  });

  it('caches both useful and "unknown" results to avoid re-querying', async () => {
    let calls = 0;
    const fetcher = async (xs: string[]) => {
      calls++;
      return xs.map((a) => ({ address: a, type: 'unknown' as const }));
    };
    await resolveIdentities([A], { fetchBatch: fetcher, now: () => 0 });
    await resolveIdentities([A], { fetchBatch: fetcher, now: () => 1000 });
    expect(calls).toBe(1);
  });

  it('refetches after TTL expires', async () => {
    let calls = 0;
    const fetcher = async (xs: string[]) => {
      calls++;
      return xs.map((a) => ({ address: a, type: 'unknown' as const }));
    };
    await resolveIdentities([A], { fetchBatch: fetcher, now: () => 0 });
    await resolveIdentities([A], { fetchBatch: fetcher, now: () => 25 * 60 * 60 * 1000 });
    expect(calls).toBe(2);
  });

  it('includes domainNames when present', async () => {
    const out = await resolveIdentities([A], {
      fetchBatch: async () => [
        { address: A, type: 'unknown', domainNames: ['leo.sol'] },
      ],
      now: () => 0,
    });
    expect(out.get(A)?.domainNames).toEqual(['leo.sol']);
  });

  it('chunks to 100 addresses per call', async () => {
    const all = Array.from({ length: 250 }, (_, i) => `Addr${String(i).padStart(40, '0')}`);
    let totalCalls = 0;
    const sizes: number[] = [];
    await resolveIdentities(all, {
      fetchBatch: async (xs) => {
        totalCalls++;
        sizes.push(xs.length);
        return xs.map((a) => ({ address: a, type: 'unknown' as const }));
      },
      now: () => 0,
    });
    expect(totalCalls).toBe(3);
    expect(sizes).toEqual([100, 100, 50]);
  });

  it('returns an empty map on fetcher failure', async () => {
    const out = await resolveIdentities([A, B], {
      fetchBatch: async () => { throw new Error('oops'); },
      now: () => 0,
    });
    expect(out.size).toBe(0);
  });

  it('marks unknown addresses as such (cache as null)', async () => {
    let calls = 0;
    const fetcher = async (xs: string[]) => {
      calls++;
      // Server doesn't return record for C
      return xs.filter((a) => a !== C).map((a) => ({ address: a, type: 'exchange', name: 'X' }));
    };
    await resolveIdentities([A, C], { fetchBatch: fetcher, now: () => 0 });
    await resolveIdentities([A, C], { fetchBatch: fetcher, now: () => 1000 });
    expect(calls).toBe(1); // C cached as null, not refetched
  });
});
