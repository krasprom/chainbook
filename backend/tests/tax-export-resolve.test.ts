import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { resolveTransferPrices, resolveTransferPricesBulk } from '../src/services/price-backfill.js';

const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function makeFetch(price: number | null) {
  return (async () => {
    const coins = price === null ? {} : { [`solana:${WIF}`]: { price, confidence: 0.99 } };
    return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

// resolveTransferPrices* drive prefetchPrices via an injected fetchImpl — opt
// back into network mode that the global setup.ts pins off.
let prevPricesFlag: string | undefined;
beforeAll(() => { prevPricesFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevPricesFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevPricesFlag; });

let userId = '';
let otherUserId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'r@example.com', passwordHash: 'x' }).returning();
  const [o] = await db.insert(users).values({ email: 'o@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  otherUserId = o!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'A', label: 'A', color: 'slate' }).returning();
  walletId = w!.id;
});

async function seed(): Promise<void> {
  await getDb().insert(transfers).values({
    userId, walletId, signature: 'sigR', blockTime: new Date('2025-06-01T10:00:00Z'),
    direction: 'in', fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF',
    amount: '500', amountRaw: '500', decimals: 6, type: 'TRANSFER', priceUsd: null,
    blockchain: 'solana', source: 'manual',
  });
}

describe('resolveTransferPrices', () => {
  it('writes the fetched price to matching unpriced rows and returns it', async () => {
    await seed();
    const res = await resolveTransferPrices(userId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(1);
    expect(res.priceUsd).toBe('0.0123');
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBe('0.0123');
  });

  it('returns resolved 0 and writes nothing when no price is available', async () => {
    await seed();
    const res = await resolveTransferPrices(userId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(null), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(0);
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBeNull();
  });

  it("does not touch another user's rows", async () => {
    await seed();
    const res = await resolveTransferPrices(otherUserId, { signature: 'sigR', mint: WIF }, { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null });
    expect(res.resolved).toBe(0);
  });
});

describe('resolveTransferPricesBulk', () => {
  it('prices every target in one sweep and reports an honest tally', async () => {
    const db = getDb();
    // Two unpriced WIF legs across two signatures + one stablecoin leg.
    await db.insert(transfers).values([
      { userId, walletId, signature: 'b1', blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'in', fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF', amount: '1', amountRaw: '1', decimals: 6, type: 'TRANSFER', priceUsd: null, blockchain: 'solana', source: 'manual' },
      { userId, walletId, signature: 'b2', blockTime: new Date('2025-06-01T10:01:00Z'), direction: 'in', fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF', amount: '2', amountRaw: '2', decimals: 6, type: 'TRANSFER', priceUsd: null, blockchain: 'solana', source: 'manual' },
      { userId, walletId, signature: 'b3', blockTime: new Date('2025-06-01T10:02:00Z'), direction: 'in', fromAddress: 'X', toAddress: 'Y', mint: USDC, symbol: 'USDC', amount: '5', amountRaw: '5', decimals: 6, type: 'TRANSFER', priceUsd: null, blockchain: 'solana', source: 'manual' },
    ]);

    const res = await resolveTransferPricesBulk(
      userId,
      [{ signature: 'b1', mint: WIF }, { signature: 'b2', mint: WIF }, { signature: 'b3', mint: USDC }],
      { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null },
    );
    expect(res.total).toBe(3);
    expect(res.priced).toBe(3);
    expect(res.noPrice).toBe(0);

    const rows = await db.select().from(transfers).where(eq(transfers.userId, userId));
    const byMint = (m: string) => rows.filter((r) => r.mint === m).map((r) => r.priceUsd);
    expect(byMint(WIF).every((p) => p === '0.0123')).toBe(true);
    expect(byMint(USDC)).toEqual(['1']); // stable pinned without a fetch
  });

  it('counts no-price targets and dedups repeated pairs', async () => {
    await seed(); // one unpriced WIF leg on sigR
    const res = await resolveTransferPricesBulk(
      userId,
      [{ signature: 'sigR', mint: WIF }, { signature: 'sigR', mint: WIF }],
      { fetchImpl: makeFetch(null), now: () => 0, priceStore: null },
    );
    expect(res.total).toBe(1); // deduped
    expect(res.priced).toBe(0);
    expect(res.noPrice).toBe(1);
  });

  it('falls back to CoinGecko for a mint DefiLlama could not price', async () => {
    await seed(); // one unpriced WIF leg on sigR, blockTime 2025-06-01T10:00:00Z
    const tsSec = Math.floor(new Date('2025-06-01T10:00:00Z').getTime() / 1000);
    // CoinGecko range endpoint returns a nearby datapoint for WIF.
    const cgFetch = (async () => new Response(
      JSON.stringify({ prices: [[tsSec * 1000, 0.0088]] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

    const res = await resolveTransferPricesBulk(
      userId,
      [{ signature: 'sigR', mint: WIF }],
      { fetchImpl: makeFetch(null), now: () => 0, priceStore: null }, // DefiLlama: no price
      { apiKey: 'demo-key', fetchImpl: cgFetch, maxHistoryDays: 0 },  // CoinGecko: has it (window off for the fixed old date)
    );
    expect(res.priced).toBe(1);
    expect(res.noPrice).toBe(0);
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBe('0.0088'); // written from CoinGecko
  });

  it('does not call CoinGecko when DefiLlama already priced the mint', async () => {
    await seed();
    let cgCalls = 0;
    const cgFetch = (async () => { cgCalls += 1; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const res = await resolveTransferPricesBulk(
      userId,
      [{ signature: 'sigR', mint: WIF }],
      { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null }, // DefiLlama prices it
      { apiKey: 'demo-key', fetchImpl: cgFetch },
    );
    expect(res.priced).toBe(1);
    expect(cgCalls).toBe(0); // no fallback needed
  });

  it("does not touch another user's rows", async () => {
    await seed();
    const res = await resolveTransferPricesBulk(
      otherUserId,
      [{ signature: 'sigR', mint: WIF }],
      { fetchImpl: makeFetch(0.0123), now: () => 0, priceStore: null },
    );
    // The other user owns no legs for this pair → nothing to price; the pair
    // has no unpriced legs so it folds into "priced" (already-priced semantics).
    expect(res.total).toBe(1);
    const [r] = await getDb().select().from(transfers).where(eq(transfers.signature, 'sigR'));
    expect(r!.priceUsd).toBeNull(); // untouched
  });
});
