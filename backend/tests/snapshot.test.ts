import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { getSnapshot } from '../src/services/snapshot.js';
import {
  _resetOnchainBalanceCacheForTests,
} from '../src/adapters/onchain-balances.js';
import { _resetCurrentPriceCacheForTests } from '../src/adapters/prices.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111111';
const JITOSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';

let userId = '';
let walletA = '';

async function seed() {
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 's@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [a] = await db.insert(wallets).values({ userId, address: 'AaaA', label: 'A', color: 'slate' }).returning();
  walletA = a!.id;
}

async function tx(over: Partial<typeof transfers.$inferInsert>) {
  await getDb().insert(transfers).values({
    userId,
    walletId: walletA,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date('2026-04-01T12:00:00Z'),
    direction: 'in',
    fromAddress: 'X',
    toAddress: 'Y',
    mint: USDC,
    symbol: 'USDC',
    amount: '100',
    amountRaw: '100000000',
    decimals: 6,
    type: 'TRANSFER',
    blockchain: 'solana',
    source: 'manual',
    ...over,
  });
}

/** Stub Helius RPC + DefiLlama via fetchImpl injection. */
function makeFetchStub(
  onchain: Map<string, number>,
  prices: Record<string, number>,
): typeof fetch {
  return async (input: unknown): Promise<Response> => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    // DefiLlama batch — /prices/historical/{ts}/{coins?searchWidth=...}
    if (url.includes('coins.llama.fi') || url.includes('llama')) {
      // Return a coins map keyed by `solana:<mint>` with the requested ts.
      const out: Record<string, { price: number; timestamp: number }> = {};
      for (const [mint, price] of Object.entries(prices)) {
        out[`solana:${mint}`] = { price, timestamp: Math.floor(Date.now() / 1000) };
      }
      return new Response(JSON.stringify({ coins: out }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // Helius / Solana JSON-RPC.
    const body = JSON.parse((input as RequestInit & { body: string }).body ?? '{}');
    const method = body.method ?? '';
    if (method === 'getBalance') {
      const sol = onchain.get(SOL) ?? 0;
      return new Response(JSON.stringify({ result: { value: Math.round(sol * 1e9) } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'getTokenAccountsByOwner') {
      const value = [...onchain.entries()]
        .filter(([m]) => m !== SOL)
        .map(([mint, ui]) => ({
          account: {
            data: {
              parsed: {
                info: {
                  mint,
                  tokenAmount: { uiAmount: ui, decimals: 6, amount: String(Math.round(ui * 1e6)) },
                },
              },
            },
          },
        }));
      return new Response(JSON.stringify({ result: { value } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200 });
  };
}

beforeEach(async () => {
  _resetOnchainBalanceCacheForTests();
  _resetCurrentPriceCacheForTests();
  await setupTestDb();
  await seed();
});

describe('getSnapshot', () => {
  it('reconstructs balance at end-of-day using on-chain anchor minus post-D flow', async () => {
    // in 1000 on D-5, out 600 on D+5 → balance(D) = 1000.
    await tx({ direction: 'in', amount: '1000', mint: USDC, blockTime: new Date('2026-03-10T10:00:00Z') });
    await tx({ direction: 'out', amount: '600', mint: USDC, blockTime: new Date('2026-03-20T10:00:00Z') });

    const stub = makeFetchStub(new Map([[USDC, 400]]), { [USDC]: 1 });
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: stub },
      priceOpts: { fetchImpl: stub, baseUrl: 'http://stub-llama' },
    });

    expect(out.date).toBe('2026-03-15');
    const usdc = out.holdings.find((h) => h.mint === USDC);
    expect(usdc).toBeTruthy();
    expect(Number(usdc!.balance)).toBeCloseTo(1000);
    // Stable mint pinned to $1 regardless of what DefiLlama would say.
    expect(usdc!.priceUsd).toBe(1);
    expect(usdc!.valueUsd).toBeCloseTo(1000);
    expect(out.totals.totalUsd).toBeCloseTo(1000);
  });

  it('drops mints first acquired strictly after the snapshot date', async () => {
    await tx({ direction: 'in', amount: '5', mint: JITOSOL, symbol: 'JitoSOL', blockTime: new Date('2026-04-01T10:00:00Z') });

    const stub = makeFetchStub(new Map([[JITOSOL, 5]]), { [JITOSOL]: 100 });
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: stub },
      priceOpts: { fetchImpl: stub, baseUrl: 'http://stub-llama' },
    });

    expect(out.holdings.find((h) => h.mint === JITOSOL)).toBeUndefined();
  });

  it('clamps a mint that was already out before D to zero (filters it out)', async () => {
    // in 100 before D, out 100 also before D → on-chain now also 0 → no holding on D.
    await tx({ direction: 'in', amount: '100', mint: USDC, blockTime: new Date('2026-03-05T10:00:00Z') });
    await tx({ direction: 'out', amount: '100', mint: USDC, blockTime: new Date('2026-03-08T10:00:00Z') });

    const stub = makeFetchStub(new Map(), {});
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: stub },
      priceOpts: { fetchImpl: stub, baseUrl: 'http://stub-llama' },
    });

    expect(out.holdings.find((h) => h.mint === USDC)).toBeUndefined();
  });

  it('falls back to DB integration when on-chain anchor is unavailable', async () => {
    // No fetchImpl that knows getBalance → onchainByMint stays empty →
    // service integrates legs up to D directly.
    await tx({ direction: 'in', amount: '200', mint: USDC, blockTime: new Date('2026-03-01T10:00:00Z') });
    await tx({ direction: 'out', amount: '50', mint: USDC, blockTime: new Date('2026-03-10T10:00:00Z') });
    await tx({ direction: 'in', amount: '999', mint: USDC, blockTime: new Date('2026-03-20T10:00:00Z') });

    const stubReturningNothing: typeof fetch = async () =>
      new Response('{}', { status: 500 });
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: stubReturningNothing },
      priceOpts: { fetchImpl: stubReturningNothing, baseUrl: 'http://stub-llama' },
    });

    const usdc = out.holdings.find((h) => h.mint === USDC);
    expect(Number(usdc!.balance)).toBeCloseTo(150);
  });

  it('returns the documented caveats string list', async () => {
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: makeFetchStub(new Map(), {}) },
      priceOpts: { fetchImpl: makeFetchStub(new Map(), {}), baseUrl: 'http://stub-llama' },
    });
    expect(out.caveats.length).toBeGreaterThan(0);
    expect(out.caveats.some((c) => /DeFi/i.test(c))).toBe(true);
  });

  it('echoes the date as YYYY-MM-DD UTC and exposes asOf at end-of-day', async () => {
    const out = await getSnapshot(userId, {
      date: new Date('2026-03-15T00:00:00Z'),
      balanceOpts: { rpcUrl: 'http://stub', fetchImpl: makeFetchStub(new Map(), {}) },
      priceOpts: { fetchImpl: makeFetchStub(new Map(), {}), baseUrl: 'http://stub-llama' },
    });
    expect(out.date).toBe('2026-03-15');
    // 2026-03-16T00:00:00.000Z minus 1 ms
    expect(out.asOf).toBe('2026-03-15T23:59:59.999Z');
  });
});
