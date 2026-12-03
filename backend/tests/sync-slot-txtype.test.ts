/**
 * W4-6 (4.6): slot + tx_type are lifted into dedicated columns at sync time.
 * Golden equivalence: a synced row carries slot/tx_type matching the Helius
 * EnhancedTransaction, and the swap-reclassification demote path restores the
 * ORIGINAL Helius type (read from tx_type, not the resolved `type`).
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

const WALLET = 'SlotWa11et111111111111111111111111111111111';
const PEER = 'SlotPeer11111111111111111111111111111111111';

function solTx(o: { sig: string; ts: number; slot: number; from: string; to: string }): EnhancedTransaction {
  return {
    signature: o.sig, timestamp: o.ts, type: 'TRANSFER', source: 'SYSTEM_PROGRAM',
    fee: 5000, feePayer: o.from, slot: o.slot,
    nativeTransfers: [{ fromUserAccount: o.from, toUserAccount: o.to, amount: 1_000_000_000 }],
    tokenTransfers: [], accountData: [], instructions: [],
  } as unknown as EnhancedTransaction;
}

function fakeClient(script: EnhancedTransaction[]): HeliusClient {
  return {
    async *iterateTransactionsByAddress(args: { afterSignature?: string }) {
      for (const tx of script) { if (args.afterSignature && tx.signature === args.afterSignature) return; yield tx; }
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
  __setAtaDiscoverForTests(async () => []);
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'slot@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: WALLET, label: 'W', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
});

afterAll(() => {
  __setHeliusClientForTests(null);
  __setAtaDiscoverForTests(null);
});

describe('4.6 slot + tx_type columns', () => {
  it('populates slot and tx_type from the Helius tx at sync time', async () => {
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'sigSlot', ts: 1767300000, slot: 296_876_256, from: PEER, to: WALLET }),
    ]));
    await syncWallet(userId, walletId);

    const db = getDb();
    const [row] = await db
      .select({ slot: transfers.slot, txType: transfers.txType, type: transfers.type })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sigSlot')));
    expect(row!.slot).toBe('296876256'); // numeric → string
    expect(row!.txType).toBe('TRANSFER'); // original Helius type
    expect(row!.type).toBe('TRANSFER'); // resolved type (same here)
  });

  it('persists the resolved type (not just tx_type) — a non-TRANSFER Helius type lands as that type', async () => {
    // Regression: the batch-INSERT destructured `type` out of the row and never
    // wrote it, so every leg fell back to the column default 'TRANSFER' — swaps,
    // stakes, everything looked like a plain transfer. Here Helius says STAKE; the
    // stored `type` MUST be STAKE, not the default.
    const stakeTx = {
      signature: 'sigStake', timestamp: 1767300001, type: 'STAKE', source: 'STAKE_PROGRAM',
      fee: 5000, feePayer: WALLET, slot: 296_876_300,
      nativeTransfers: [{ fromUserAccount: WALLET, toUserAccount: PEER, amount: 2_000_000_000 }],
      tokenTransfers: [], accountData: [], instructions: [],
    } as unknown as EnhancedTransaction;
    __setHeliusClientForTests(fakeClient([stakeTx]));
    await syncWallet(userId, walletId);

    const db = getDb();
    const [row] = await db
      .select({ type: transfers.type, txType: transfers.txType })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.signature, 'sigStake')));
    expect(row!.txType).toBe('STAKE'); // original Helius type lifted verbatim
    expect(row!.type).toBe('STAKE');   // resolved type — must be persisted, not defaulted
  });
});
