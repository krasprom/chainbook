/**
 * A hung external fetch (TCP connection that never responds) was blocking the
 * sync pipeline forever — no Helius/DefiLlama/ATA fetch had a timeout, so one
 * stuck socket held the per-user sync queue slot indefinitely and the sync
 * never reached its final SWAP-classification pass (all types stayed TRANSFER).
 * withFetchTimeout wraps any fetch impl so each request aborts after `ms`.
 */
import { describe, it, expect } from 'vitest';
import { withFetchTimeout } from '../src/lib/fetch-timeout.js';

describe('withFetchTimeout', () => {
  it('aborts a fetch that never resolves, instead of hanging forever', async () => {
    // Simulate a hung socket: resolves only if/when its signal aborts.
    const hangingFetch = ((_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }
        // Otherwise never settles — that's the bug we're guarding against.
      })) as unknown as typeof fetch;

    const wrapped = withFetchTimeout(hangingFetch, 50);

    await expect(wrapped('https://example.test/hang')).rejects.toThrow();
  });

  it('aborts when headers arrive but the BODY hangs, even if the body ignores the signal', async () => {
    // The real-world bug: DefiLlama (behind Cloudflare) returns 200 headers,
    // then stalls sending the body. fetch() resolves; the hang is in res.json().
    // Critically, the native undici body does NOT abort on a post-resolve
    // signal — so the wrapper must enforce the timeout over the WHOLE cycle
    // (request + body read), not just the request. This fake body NEVER settles
    // and NEVER observes a signal, mimicking that behavior.
    const headersOkBodyHangsForever = (() => {
      const body = new ReadableStream<Uint8Array>({
        start() {
          // never enqueue, never close, never error, ignores any signal.
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as unknown as typeof fetch;

    const wrapped = withFetchTimeout(headersOkBodyHangsForever, 50);
    const res = await wrapped('https://example.test/slow-body');
    // Reading the body must reject within the timeout, not hang forever.
    await expect(res.json()).rejects.toThrow();
  });

  it('passes a normal fast response straight through', async () => {
    const fastFetch = (async () =>
      new Response('ok', { status: 200 })) as unknown as typeof fetch;

    const wrapped = withFetchTimeout(fastFetch, 1000);
    const res = await wrapped('https://example.test/ok');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('preserves a caller-supplied signal (still aborts on the caller abort too)', async () => {
    const hangingFetch = ((_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;

    const wrapped = withFetchTimeout(hangingFetch, 10_000); // long timeout
    const ac = new AbortController();
    const p = wrapped('https://example.test/hang', { signal: ac.signal });
    ac.abort(); // caller aborts well before the timeout

    await expect(p).rejects.toThrow();
  });
});
