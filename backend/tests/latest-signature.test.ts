import { describe, it, expect, beforeEach } from 'vitest';
import {
  getLatestOnchainSignature,
  _resetLatestSignatureCacheForTests,
} from '../src/adapters/latest-signature.js';

function rpcOk(signature: string | null): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: signature === null ? [] : [{ signature }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
}

describe('getLatestOnchainSignature', () => {
  beforeEach(() => _resetLatestSignatureCacheForTests());

  it('returns the newest signature string', async () => {
    const s = await getLatestOnchainSignature('So1anaAddr111', {
      fetchImpl: rpcOk('5xSig...abc'),
      rpcUrl: 'http://fake',
    });
    expect(s).toBe('5xSig...abc');
  });

  it('returns null for an address with no history', async () => {
    const s = await getLatestOnchainSignature('So1anaAddr222', {
      fetchImpl: rpcOk(null),
      rpcUrl: 'http://fake',
    });
    expect(s).toBeNull();
  });

  it('returns null on RPC failure and does not cache the failure', async () => {
    const failing = (async () => new Response('nope', { status: 500 })) as typeof fetch;
    const s1 = await getLatestOnchainSignature('So1anaAddr333', {
      fetchImpl: failing,
      rpcUrl: 'http://fake',
    });
    expect(s1).toBeNull();
    // Recovery on the next call — the 500 must not be pinned for the TTL.
    const s2 = await getLatestOnchainSignature('So1anaAddr333', {
      fetchImpl: rpcOk('sig-after-recovery'),
      rpcUrl: 'http://fake',
    });
    expect(s2).toBe('sig-after-recovery');
  });

  it('serves from cache within the TTL without a second network call', async () => {
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ result: [{ signature: 'cached-sig' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const now = () => 1_000_000;
    await getLatestOnchainSignature('So1anaAddr444', { fetchImpl: counting, rpcUrl: 'http://fake', now });
    await getLatestOnchainSignature('So1anaAddr444', { fetchImpl: counting, rpcUrl: 'http://fake', now });
    expect(calls).toBe(1);
  });
});
