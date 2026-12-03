/**
 * W4-1 golden test: the Helius adapter retries transient 429/5xx with backoff
 * and fails fast on permanent 4xx. Written first; pins the exact policy.
 */
import { describe, it, expect } from 'vitest';
import { createHeliusClient, HeliusError } from '../src/adapters/helius.js';

function res(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

// No real waiting in tests.
const noSleep = async () => {};

describe('Helius adapter retry/backoff', () => {
  it('retries a 429 then succeeds (re-issues the fetch, not a re-read)', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return res(429, 'rate limited', { 'retry-after': '0' });
      return res(200, []);
    }) as unknown as typeof fetch;

    const client = createHeliusClient({ apiKey: 'k', fetchImpl, sleepImpl: noSleep });
    const out = await client.getTransactionsByAddress({ address: 'addr', limit: 10 });
    expect(out).toEqual([]);
    expect(calls).toBe(2); // one retry
  });

  it('retries 5xx as well', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls <= 2) return res(503, 'unavailable');
      return res(200, []);
    }) as unknown as typeof fetch;
    const client = createHeliusClient({ apiKey: 'k', fetchImpl, sleepImpl: noSleep });
    await client.getTransactionsByAddress({ address: 'addr' });
    expect(calls).toBe(3);
  });

  it('does NOT retry a permanent 4xx (fails fast on bad key/pubkey)', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return res(401, 'unauthorized');
    }) as unknown as typeof fetch;
    const client = createHeliusClient({ apiKey: 'k', fetchImpl, sleepImpl: noSleep });
    await expect(client.getTransactionsByAddress({ address: 'addr' })).rejects.toBeInstanceOf(HeliusError);
    expect(calls).toBe(1); // no retry
  });

  it('gives up after max attempts on a persistent 429', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return res(429, 'rate limited');
    }) as unknown as typeof fetch;
    const client = createHeliusClient({ apiKey: 'k', fetchImpl, sleepImpl: noSleep, maxRetries: 3 });
    await expect(client.getTransactionsByAddress({ address: 'addr' })).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(4); // 1 initial + 3 retries
  });

  it('also retries the inline-fetch getTransactionsBatch path', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return res(429, 'rate limited');
      return res(200, []);
    }) as unknown as typeof fetch;
    const client = createHeliusClient({ apiKey: 'k', fetchImpl, sleepImpl: noSleep });
    const out = await client.getTransactionsBatch(['sig1']);
    expect(out).toEqual([]);
    expect(calls).toBe(2);
  });
});
