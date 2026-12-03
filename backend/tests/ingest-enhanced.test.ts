// backend/tests/ingest-enhanced.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { ingestEnhancedTransactions } from '../src/services/sync.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';

const W = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const FROM = 'EG2ziPBR4uc9MzCLxBmnrE7cozKZV8DTvVSxPWXiQ8vh';

function claimTx(): EnhancedTransaction {
  return {
    description: '', type: 'UNKNOWN', source: 'UNKNOWN', fee: 5000, feePayer: FROM,
    signature: 'PteAbrCTCrUYAsRGsig', slot: 454060133, timestamp: 1791332443,
    nativeTransfers: [{ fromUserAccount: FROM, toUserAccount: W, amount: 12_278_436_540 }],
    tokenTransfers: [], accountData: [], transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;
}

describe('ingestEnhancedTransactions', () => {
  beforeEach(async () => { await setupTestDb(); });

  it('normalizes + inserts from the wallet perspective with a forced type, idempotently', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: 'i@x.io' }).returning();
    const [w] = await db.insert(wallets).values({ userId: u!.id, address: W, label: 'v' }).returning();
    const first = await ingestEnhancedTransactions(u!.id, w!, [claimTx()], { forceType: 'MEV_COMMISSION' });
    expect(first.inserted).toBe(1);
    expect(first.insertedSlots).toEqual([454060133]);
    const again = await ingestEnhancedTransactions(u!.id, w!, [claimTx()], { forceType: 'MEV_COMMISSION' });
    expect(again.inserted).toBe(0);
    const rows = await db.select().from(transfers);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('MEV_COMMISSION');
    expect(rows[0]!.direction).toBe('in');
    expect(rows[0]!.amountRaw).toBe('12278436540');
  });
});
