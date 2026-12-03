import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHeliusClient } from '../src/adapters/helius.js';
import {
  collectMints,
  makeSymbolResolver,
  prefetchSymbols,
} from '../src/adapters/symbols.js';
import {
  SOL_MINT_NORMALIZED,
  type EnhancedTransaction,
} from '../src/adapters/helius-types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const examples = join(__dirname, '..', '..', 'examples');
const txs = JSON.parse(
  readFileSync(join(examples, 'api-transaction.json'), 'utf8'),
) as EnhancedTransaction[];

describe('collectMints', () => {
  it('returns unique mints excluding native SOL marker', () => {
    const mints = collectMints(txs);
    expect(mints.length).toBeGreaterThan(0);
    expect(mints).not.toContain(SOL_MINT_NORMALIZED);
    expect(new Set(mints).size).toBe(mints.length);
  });
});

describe('prefetchSymbols + makeSymbolResolver', () => {
  it('hardcodes SOL/wSOL and merges DAS results', async () => {
    const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init!.body));
      const ids = body.params.ids as string[];
      const result = ids.map((id) =>
        id === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
          ? { id, token_info: { symbol: 'USDC', decimals: 6 } }
          : null,
      );
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', result, id: 'getAssetBatch' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = createHeliusClient({ apiKey: 'test', fetchImpl: fakeFetch });
    const table = await prefetchSymbols(client, [
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      'UnknownMint11111111111111111111111111111111',
    ]);
    expect(table.get(SOL_MINT_NORMALIZED)).toEqual({ symbol: 'SOL', decimals: 9 });
    expect(table.get('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toEqual({
      symbol: 'USDC',
      decimals: 6,
    });
    expect(table.has('UnknownMint11111111111111111111111111111111')).toBe(false);

    const resolve = makeSymbolResolver(table);
    expect(resolve(SOL_MINT_NORMALIZED)).toBe('SOL');
    expect(resolve('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe('USDC');
    expect(resolve('UnknownMint11111111111111111111111111111111')).toBe(null);
  });

  it('returns empty table when no mints requested (still has hardcoded)', async () => {
    const fakeFetch: typeof fetch = vi.fn();
    const client = createHeliusClient({ apiKey: 'test', fetchImpl: fakeFetch });
    const table = await prefetchSymbols(client, []);
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(table.get(SOL_MINT_NORMALIZED)).toBeDefined();
  });
});

describe('iterateTransactionsByAddress', () => {
  it('paginates using before-signature and stops on short page', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (url) => {
      const u = new URL(String(url));
      calls.push(u.search);
      const before = u.searchParams.get('before-signature');
      const page =
        before == null
          ? [{ signature: 'sig1' }, { signature: 'sig2' }]
          : before === 'sig2'
            ? [{ signature: 'sig3' }]
            : [];
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const client = createHeliusClient({ apiKey: 'test', fetchImpl: fakeFetch });
    const out: string[] = [];
    for await (const tx of client.iterateTransactionsByAddress({
      address: 'AnyAddress',
      limit: 2,
    })) {
      out.push((tx as { signature: string }).signature);
    }
    expect(out).toEqual(['sig1', 'sig2', 'sig3']);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('before-signature=sig2');
  });

  it('respects maxPages cap', async () => {
    const fakeFetch: typeof fetch = vi.fn(
      async () =>
        new Response(JSON.stringify([{ signature: 's1' }, { signature: 's2' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = createHeliusClient({ apiKey: 'test', fetchImpl: fakeFetch });
    const out: string[] = [];
    for await (const tx of client.iterateTransactionsByAddress({
      address: 'AnyAddress',
      limit: 2,
      maxPages: 2,
    })) {
      out.push((tx as { signature: string }).signature);
    }
    expect(out).toHaveLength(4);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });
});
