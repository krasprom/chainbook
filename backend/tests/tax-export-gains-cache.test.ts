/**
 * HIGH-15 golden test: runGains caches the full-history FIFO result per
 * (user, scope, toggles) and invalidates it when the underlying transfers
 * change (insert, price backfill, spam flag). Equivalence is the guard — the
 * cached path must return the same disposals as a cold compute.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { runGains, _resetGainsCacheForTests } from '../src/services/tax-export/gains.js';

const SOL = 'So11111111111111111111111111111111111111111';
let userId = '';
let walletId = '';

async function tx(o: {
  sig: string; dir: 'in' | 'out'; amount: string; amountRaw: string;
  price: string | null; ts: string; spam?: boolean;
}): Promise<void> {
  const db = getDb();
  await db.insert(transfers).values({
    userId, walletId, signature: o.sig, blockTime: new Date(o.ts), direction: o.dir,
    fromAddress: o.dir === 'in' ? 'EXT' : 'Aaa', toAddress: o.dir === 'in' ? 'Aaa' : 'EXT',
    mint: SOL, symbol: 'SOL', amount: o.amount, amountRaw: o.amountRaw, decimals: 9,
    type: 'TRANSFER', priceUsd: o.price, isSpam: o.spam ?? false, isBlocked: false,
    visible: true, isRentOverhead: false,
  });
}

const SCOPE = 'per-wallet' as const;
const TOGGLES = { untrackedOut: 'migrate' as const, untrackedIn: 'zero' as const };

beforeEach(async () => {
  await setupTestDb();
  _resetGainsCacheForTests();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'gcache@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'Aaa', label: 'W', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
});

describe('runGains caching', () => {
  it('returns identical results on repeated calls (cache hit) and after a manual cache reset (cold)', async () => {
    await tx({ sig: 'buy', dir: 'in', amount: '2', amountRaw: '2000000000', price: '100', ts: '2025-01-01T00:00:00Z' });
    await tx({ sig: 'sell', dir: 'out', amount: '2', amountRaw: '2000000000', price: '300', ts: '2025-06-01T00:00:00Z' });

    const a = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES); // cold
    const b = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES); // cache hit
    _resetGainsCacheForTests();
    const c = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES); // cold again

    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(a.disposals).toHaveLength(1);
    expect(a.disposals[0]).toMatchObject({ proceedsUsd: 600, basisUsd: 200, gainUsd: 400 });
  });

  it('invalidates when a new transfer is inserted (token changes)', async () => {
    await tx({ sig: 'buy', dir: 'in', amount: '1', amountRaw: '1000000000', price: '100', ts: '2025-01-01T00:00:00Z' });
    await tx({ sig: 'sell1', dir: 'out', amount: '1', amountRaw: '1000000000', price: '150', ts: '2025-06-01T00:00:00Z' });

    const before = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES);
    expect(before.disposals).toHaveLength(1);

    // Insert another buy+sell — the cache must NOT serve the stale 1-row result.
    await tx({ sig: 'buy2', dir: 'in', amount: '1', amountRaw: '1000000000', price: '100', ts: '2025-02-01T00:00:00Z' });
    await tx({ sig: 'sell2', dir: 'out', amount: '1', amountRaw: '1000000000', price: '200', ts: '2025-07-01T00:00:00Z' });

    const after = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES);
    expect(after.disposals).toHaveLength(2);
  });

  it('invalidates when a price backfill fills a NULL price (priced-count changes)', async () => {
    await tx({ sig: 'buy', dir: 'in', amount: '1', amountRaw: '1000000000', price: null, ts: '2025-01-01T00:00:00Z' });
    await tx({ sig: 'sell', dir: 'out', amount: '1', amountRaw: '1000000000', price: '150', ts: '2025-06-01T00:00:00Z' });

    const before = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES);
    // Buy had no price → $0 basis (zero_basis caveat present).
    expect(before.disposals[0]!.basisIsZero).toBe(true);
    expect(before.caveats.some((c) => c.kind === 'zero_basis')).toBe(true);

    // Backfill the buy's price → basis is now real; cache must refresh.
    const db = getDb();
    await db.update(transfers).set({ priceUsd: '100' }).where(eq(transfers.signature, 'buy'));

    const after = await runGains(userId, SCOPE, 'fifo', {}, TOGGLES);
    expect(after.disposals[0]!.basisIsZero).toBe(false);
    expect(after.disposals[0]!.basisUsd).toBe(100);
  });

  it('serialises concurrent uncached calls into one consistent result (6.3)', async () => {
    await tx({ sig: 'buy', dir: 'in', amount: '2', amountRaw: '2000000000', price: '100', ts: '2025-01-01T00:00:00Z' });
    await tx({ sig: 'sell', dir: 'out', amount: '2', amountRaw: '2000000000', price: '300', ts: '2025-06-01T00:00:00Z' });
    _resetGainsCacheForTests();

    // Fire several concurrent cold requests (the probe + export + a Pull-all
    // burst). The per-user lock serialises them; every caller sees the same
    // disposal set — no torn/partial compute.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => runGains(userId, SCOPE, 'fifo', {}, TOGGLES)),
    );
    for (const r of results) {
      expect(r.disposals).toHaveLength(1);
      expect(r.disposals[0]).toMatchObject({ proceedsUsd: 600, basisUsd: 200, gainUsd: 400 });
      // Every concurrent caller sees the identical, fully-formed result.
      expect(r).toEqual(results[0]);
    }
  });
});
