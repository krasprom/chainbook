/**
 * Verifies that syncWallet emits sync_started and sync_completed rows into
 * appLogs. Mirror harness from sync-streaming.test.ts.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, appLogs } from '../src/db/schema.js';
import {
  syncWallet,
  __setHeliusClientForTests,
  __setAtaDiscoverForTests,
  _resetRecomputeFingerprintsForTests,
} from '../src/services/sync.js';
import { _resetLogInsertCounterForTests } from '../src/services/activity-log.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';
import type { HeliusClient } from '../src/adapters/helius.js';

const WALLET = 'LogTestWa11et1111111111111111111111111111111';
const PEER   = 'LogTestPeer111111111111111111111111111111111';
const LAMPORTS = 500_000_000;

function solTx(sig: string, ts: number): EnhancedTransaction {
  return {
    signature: sig, timestamp: ts, type: 'TRANSFER', source: 'SYSTEM_PROGRAM',
    fee: 5000, feePayer: PEER, slot: 999,
    nativeTransfers: [{ fromUserAccount: PEER, toUserAccount: WALLET, amount: LAMPORTS }],
    tokenTransfers: [], accountData: [], instructions: [],
  } as unknown as EnhancedTransaction;
}

function fakeClient(txs: EnhancedTransaction[]): HeliusClient {
  return {
    async *iterateTransactionsByAddress() {
      for (const tx of txs) yield tx;
    },
    async getTransactionsBatch() { return []; },
    async getAssetBatch() { return new Map(); },
  } as unknown as HeliusClient;
}

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  _resetRecomputeFingerprintsForTests();
  _resetLogInsertCounterForTests();
  __setAtaDiscoverForTests(async () => []);
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'activitylog@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: WALLET, label: 'LogWallet', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
});

afterAll(() => {
  __setHeliusClientForTests(null);
  __setAtaDiscoverForTests(null);
});

describe('activity-log: sync pipeline events', () => {
  it('records sync_started and sync_completed for a successful sync', async () => {
    __setHeliusClientForTests(fakeClient([
      solTx('log-sig-1', 1767300001),
      solTx('log-sig-2', 1767300000),
    ]));

    await syncWallet(userId, walletId);

    const db = getDb();
    const kinds = (await db.select().from(appLogs).where(eq(appLogs.userId, userId)))
      .map((r) => r.eventKind);

    expect(kinds).toContain('sync_started');
    expect(kinds).toContain('sync_completed');
  });

  it('sync_started uses wallet address (not ciphertext) when label is encrypted', async () => {
    // Seed a second user + wallet whose label is an encrypted ciphertext blob.
    // The sync_started log message must NOT embed the ciphertext.
    const db = getDb();
    const [u2] = await db.insert(users).values({ email: 'encrypted-label@test.local' }).returning({ id: users.id });
    const encLabel = 'enc:v1:SOMECIPHERTEXT';
    const [w2] = await db
      .insert(wallets)
      .values({ userId: u2!.id, address: WALLET, label: encLabel, internal: true })
      .returning({ id: wallets.id });

    __setHeliusClientForTests(fakeClient([]));
    await syncWallet(u2!.id, w2!.id);

    const rows = await db.select().from(appLogs).where(eq(appLogs.userId, u2!.id));
    const startedRow = rows.find((r) => r.eventKind === 'sync_started');
    expect(startedRow).toBeDefined();
    // Must not embed the raw ciphertext in the human-readable log message.
    expect(startedRow!.message).not.toContain('enc:v1:');
    // Must fall back to the wallet address so the entry is still identifiable.
    expect(startedRow!.message).toContain(WALLET);
  });
});
