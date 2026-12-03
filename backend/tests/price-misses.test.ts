/**
 * PRICE-001: a repeat "Pull all" must NOT re-hit the price providers for
 * (mint, bucket) pairs a recent run already proved have no price anywhere.
 * The first bulk resolve records a miss; the second skips the provider call.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, priceMisses } from '../src/db/schema.js';
import { resolveTransferPricesBulk } from '../src/services/price-backfill.js';

const DEAD_MINT = 'DeaDMeMe1111111111111111111111111111111111'; // no price anywhere
const SIG = 'sigDeadMeme1111111111111111111111111111111111111111111111111111111111111111111111111111';

let prevFlag: string | undefined;
beforeAll(() => { prevFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevFlag; });

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'miss@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'MissWallet', label: 'M', color: 'slate' }).returning({ id: wallets.id });
  walletId = w!.id;
  await db.insert(transfers).values({
    userId, walletId, signature: SIG, blockTime: new Date('2024-01-01T00:00:00Z'),
    direction: 'in', fromAddress: 'X', toAddress: 'MissWallet', mint: DEAD_MINT, symbol: 'DEAD',
    amount: '1000', amountRaw: '1000000000', decimals: 6, type: 'TRANSFER', blockchain: 'solana', source: 'manual',
    // priceUsd left NULL → the bulk resolve will try to price it.
  });
});

// DefiLlama with an empty `coins` map → the mint gets no price (a genuine miss).
function emptyCoins(): Response {
  return new Response(JSON.stringify({ coins: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('PRICE-001 — persistent negative-cache for unpriceable mints', () => {
  it('records a miss on the first run and skips the provider on the second', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return emptyCoins(); }) as unknown as typeof fetch;
    const opts = { fetchImpl, recentWindowSeconds: 0, priceStore: null as null, bucketSeconds: 300, abortOn429Streak: 5, sleepImpl: async () => {} };

    const r1 = await resolveTransferPricesBulk(userId, [{ signature: SIG, mint: DEAD_MINT }], opts);
    expect(r1.noPrice).toBe(1);
    expect(r1.priced).toBe(0);
    expect(calls).toBeGreaterThan(0); // provider was hit
    const callsAfter1 = calls;

    // A miss row was persisted.
    const misses = await getDb().select({ mint: priceMisses.mint }).from(priceMisses);
    expect(misses.length).toBe(1);
    expect(misses[0]!.mint).toBe(DEAD_MINT);

    const r2 = await resolveTransferPricesBulk(userId, [{ signature: SIG, mint: DEAD_MINT }], opts);
    expect(r2.noPrice).toBe(1); // still no price
    expect(calls).toBe(callsAfter1); // provider NOT hit again — skipped via the miss cache
  });
});
