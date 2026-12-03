/**
 * SYNC-001: the per-ATA high-water cursor must advance ONLY after the ATA-only
 * transfers have been fetched and inserted. If the detail fetch/insert fails but
 * the cursor was already advanced, those transfers are skipped forever on the
 * next sync (the walk resumes above the cursor) and the reconstructed balance
 * drifts from on-chain. The ATA block is best-effort (non-fatal), so the sync
 * itself completes either way — the invariant is purely about the cursor.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, ataSyncCursors } from '../src/db/schema.js';
import {
  syncWallet,
  __setHeliusClientForTests,
  __setAtaDiscoverForTests,
  _resetRecomputeFingerprintsForTests,
} from '../src/services/sync.js';
import type { HeliusClient } from '../src/adapters/helius.js';

const WALLET = 'AtaCursorWa11et1111111111111111111111111111';
const ATA = 'AtaAccount11111111111111111111111111111111';

// Root iterator empty — this test is only about the ATA discovery path.
function client(opts: { detailThrows: boolean }): HeliusClient {
  return {
    // eslint-disable-next-line require-yield
    async *iterateTransactionsByAddress() {
      return;
    },
    async getTransactionsBatch() {
      if (opts.detailThrows) throw new Error('injected ATA detail-fetch failure');
      return [];
    },
    async getAssetBatch() {
      return new Map();
    },
  } as unknown as HeliusClient;
}

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  _resetRecomputeFingerprintsForTests();
  // ATA discovery finds one new sig on one ATA, with a high-water cursor to save.
  __setAtaDiscoverForTests(async () => ({
    signatures: ['ataSig1'],
    cursors: new Map([[ATA, 'ataSig1']]),
  }));
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'ata-cursor@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: WALLET, label: 'W', internal: true })
    .returning({ id: wallets.id });
  walletId = w!.id;
});

afterAll(() => {
  __setHeliusClientForTests(null);
  __setAtaDiscoverForTests(null);
});

async function savedCursor(): Promise<string | null> {
  const db = getDb();
  const [row] = await db
    .select({ ls: ataSyncCursors.lastSignature })
    .from(ataSyncCursors)
    .where(eq(ataSyncCursors.walletId, walletId));
  return row?.ls ?? null;
}

describe('SYNC-001 — per-ATA cursor is gated on insert success', () => {
  it('does NOT advance the ATA cursor when the detail fetch fails', async () => {
    __setHeliusClientForTests(client({ detailThrows: true }));
    await syncWallet(userId, walletId); // non-fatal; resolves
    expect(await savedCursor()).toBeNull();
  });

  it('advances the ATA cursor after the detail fetch+insert succeeds', async () => {
    __setHeliusClientForTests(client({ detailThrows: false }));
    await syncWallet(userId, walletId);
    expect(await savedCursor()).toBe('ataSig1');
  });
});
