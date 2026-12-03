import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { sql } from 'drizzle-orm';

const SOL_MINT = 'So11111111111111111111111111111111111111111';
const FROM = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const TO = '4Yvpn7weAvGgFw71qPFCfHK1nMfChCemAvKAYwAzJoSm';

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'dedup@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: FROM, label: 'A', color: 'slate' }).returning();
  walletId = w!.id;
});

async function legInsertOnConflict(amountRaw: string, amount: string) {
  // Mirror the sync pipeline shape: ON CONFLICT (dedup_key) DO NOTHING.
  return getDb().execute(sql`
    INSERT INTO transfers (
      user_id, wallet_id, signature, block_time, direction,
      from_address, to_address, mint, symbol, amount, amount_raw,
      decimals, type, blockchain, source
    ) VALUES (
      ${userId}, ${walletId}, 'sig-dflow-swap', NOW(), 'out',
      ${FROM}, ${TO}, ${SOL_MINT}, 'SOL', ${amount}, ${amountRaw},
      9, 'SWAP', 'solana', 'helius'
    )
    ON CONFLICT ON CONSTRAINT transfers_dedup_key DO NOTHING
  `);
}

describe('transfers_dedup_key includes amount_raw', () => {
  it('keeps both legs when one signature has same (mint, direction, from, to) but different amounts', async () => {
    // Real DFLOW SWAP pattern: rent payment + swap principal both go
    // BNSr4 → 4Yvpn7we as native SOL outflows in the same tx.
    await legInsertOnConflict('2039280', '0.00203928'); // rent
    await legInsertOnConflict('3000000000', '3.0');      // principal — must NOT be dropped

    const rows = await getDb()
      .select({ amountRaw: transfers.amountRaw })
      .from(transfers)
      .where(sql`${transfers.signature} = 'sig-dflow-swap'`);

    expect(rows.map((r) => r.amountRaw).sort()).toEqual(['2039280', '3000000000']);
  });

  it('still de-duplicates true duplicates (identical leg inserted twice)', async () => {
    await legInsertOnConflict('3000000000', '3.0');
    await legInsertOnConflict('3000000000', '3.0'); // exact replay → must be dropped

    const rows = await getDb()
      .select()
      .from(transfers)
      .where(sql`${transfers.signature} = 'sig-dflow-swap'`);

    expect(rows.length).toBe(1);
  });

  // Postgres ON CONFLICT with a *column list* requires the listed columns
  // to match an existing unique constraint exactly — same set, no extras
  // missing. Drizzle's onConflictDoNothing({ target: [...] }) goes that
  // route, so the target list in services/sync.ts:insertTransfer must
  // mirror transfers_dedup_key. This test would have caught the prod
  // sync failure where the target was 6 cols but the constraint was 7.
  it('Drizzle onConflictDoNothing with the same target list as the constraint succeeds', async () => {
    // Mirrors insertTransfer's column list — must compile and run.
    const r = await getDb()
      .insert(transfers)
      .values({
        userId,
        walletId,
        signature: 'drizzle-on-conflict-test',
        blockTime: new Date(),
        direction: 'out',
        fromAddress: FROM,
        toAddress: TO,
        mint: SOL_MINT,
        symbol: 'SOL',
        amount: '1',
        amountRaw: '1000000000',
        decimals: 9,
        type: 'TRANSFER',
        blockchain: 'solana',
        source: 'helius',
      })
      .onConflictDoNothing({
        target: [
          transfers.signature,
          transfers.walletId,
          transfers.mint,
          transfers.direction,
          transfers.fromAddress,
          transfers.toAddress,
          transfers.amountRaw,
        ],
      })
      .returning({ id: transfers.id });
    expect(r).toHaveLength(1);
  });
});
