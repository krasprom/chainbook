/**
 * W4-6 behavioral tests driving the FULL sync, proving the skip wrappers:
 *  - a no-op resync with unchanged inputs SKIPS the spam + blocked recompute
 *    (proven: a manual flag flip survives the no-op sync — a real recompute
 *    would correct it);
 *  - a sync that grows the trusted set still re-runs the spam pass.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import {
  syncWallet,
  __setHeliusClientForTests,
  __setAtaDiscoverForTests,
  _resetRecomputeFingerprintsForTests,
} from '../src/services/sync.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';
import type { HeliusClient } from '../src/adapters/helius.js';

const WALLET = 'WSkipWa11et1111111111111111111111111111111';
const PEER = 'PeerSkip111111111111111111111111111111111111';

function solTx(o: { sig: string; ts: number; from: string; to: string; lamports: number }): EnhancedTransaction {
  return {
    signature: o.sig, timestamp: o.ts, type: 'TRANSFER', source: 'SYSTEM_PROGRAM',
    fee: 5000, feePayer: o.from, slot: 1000,
    nativeTransfers: [{ fromUserAccount: o.from, toUserAccount: o.to, amount: o.lamports }],
    tokenTransfers: [], accountData: [], instructions: [],
  } as unknown as EnhancedTransaction;
}
function fakeClient(script: EnhancedTransaction[]): HeliusClient {
  return {
    async *iterateTransactionsByAddress(args: { afterSignature?: string }) {
      for (const tx of script) { if (args.afterSignature && tx.signature === args.afterSignature) return; yield tx; }
    },
    async getTransactionsBatch() { return []; },
  } as unknown as HeliusClient;
}

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  _resetRecomputeFingerprintsForTests();
  __setAtaDiscoverForTests(async () => []);
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'skip@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: WALLET, label: 'W', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
});

afterAll(() => {
  __setHeliusClientForTests(null);
  __setAtaDiscoverForTests(null);
});

describe('W4-6: no-op resync skips the spam + blocked recompute', () => {
  it('a manual is_spam / is_blocked flip survives a no-op resync (proves the pass was skipped)', async () => {
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'sigA', ts: 1767300100, from: PEER, to: WALLET, lamports: 1_000_000_000 }),
    ]));
    await syncWallet(userId, walletId); // first sync: real recompute, sets fingerprint

    const db = getDb();
    // Manually flip flags to values the detector would NOT produce (this is a
    // normal in-amount, not spam; counterparty isn't blocked).
    await db.update(transfers)
      .set({ isSpam: true, isBlocked: true })
      .where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sigA')));

    // No-op resync: same client, cursor set → zero new tx, inputs unchanged.
    await syncWallet(userId, walletId);

    const [row] = await db.select({ isSpam: transfers.isSpam, isBlocked: transfers.isBlocked })
      .from(transfers).where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sigA')));
    // If the recompute had RUN, both would be corrected to false. They survive
    // → the skip wrappers short-circuited (the provable no-op).
    expect(row!.isSpam).toBe(true);
    expect(row!.isBlocked).toBe(true);
  });
});

describe('W4-6: a sync that grows the trusted set still re-runs spam', () => {
  it('does NOT skip when a new outgoing destination appears', async () => {
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'sig1', ts: 1767300100, from: PEER, to: WALLET, lamports: 1_000_000_000 }),
    ]));
    await syncWallet(userId, walletId); // fingerprint set

    const db = getDb();
    // Plant a row the recompute WOULD correct (manually mis-flagged spam).
    await db.update(transfers).set({ isSpam: true })
      .where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sig1')));

    // Second sync brings a NEW outgoing payment → trusted set grows → the spam
    // pass must run (fingerprint differs), correcting the mis-flag.
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'sig2', ts: 1767300200, from: WALLET, to: 'NewPayee11111111111111111111111111111111111', lamports: 500_000_000 }),
      solTx({ sig: 'sig1', ts: 1767300100, from: PEER, to: WALLET, lamports: 1_000_000_000 }),
    ]));
    await syncWallet(userId, walletId);

    const [row] = await db.select({ isSpam: transfers.isSpam })
      .from(transfers).where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sig1')));
    // Recompute ran (trusted set changed) → the bogus spam flag was corrected.
    expect(row!.isSpam).toBe(false);
  });
});
