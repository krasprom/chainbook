import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, contacts } from '../src/db/schema.js';
import { recomputeBlockedForUser } from '../src/services/blocklist.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SCAMMER_A = 'ScamA111111111111111111111111111111111111';
const SCAMMER_B = 'ScamB222222222222222222222222222222222222';
const FRIEND = 'FriendC3333333333333333333333333333333333';

let userId = '';
let walletId = '';

async function seed() {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: 'b@example.com', passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'MyWallet', label: 'Main', color: 'slate' })
    .returning();
  walletId = w!.id;
}

async function tx(direction: 'in' | 'out', counterparty: string, isBlocked = false): Promise<void> {
  const fromAddress = direction === 'in' ? counterparty : 'MyWallet';
  const toAddress = direction === 'in' ? 'MyWallet' : counterparty;
  await getDb().insert(transfers).values({
    userId,
    walletId,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date(),
    direction,
    fromAddress,
    toAddress,
    mint: USDC,
    symbol: 'USDC',
    amount: '10',
    amountRaw: '10000000',
    decimals: 6,
    type: 'TRANSFER',
    blockchain: 'solana',
    source: 'manual',
    isBlocked,
  });
}

async function blockedCount(): Promise<number> {
  const rows = await getDb()
    .select({ id: transfers.id })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.isBlocked, true)));
  return rows.length;
}

beforeEach(async () => {
  await setupTestDb();
  await seed();
});

describe('recomputeBlockedForUser', () => {
  it('runs cleanly with an empty blocklist (regression: ANY(()::text[]) syntax error)', async () => {
    await tx('in',  FRIEND);
    await tx('out', FRIEND);
    await expect(recomputeBlockedForUser(userId)).resolves.toBeUndefined();
    expect(await blockedCount()).toBe(0);
  });

  it('clears stale is_blocked flags when the address is removed from the list', async () => {
    await tx('in', FRIEND, /* isBlocked */ true);
    await recomputeBlockedForUser(userId); // empty contacts → all flags clear
    expect(await blockedCount()).toBe(0);
  });

  it('flags incoming transfers from a blocked address', async () => {
    await getDb().insert(contacts).values({
      userId, address: SCAMMER_A, label: 'Scammer A', isBlocked: true,
    });
    await tx('in', SCAMMER_A);
    await tx('in', FRIEND);
    await recomputeBlockedForUser(userId);
    expect(await blockedCount()).toBe(1);
  });

  it('flags outgoing transfers to a blocked address', async () => {
    await getDb().insert(contacts).values({
      userId, address: SCAMMER_A, label: 'Scammer A', isBlocked: true,
    });
    await tx('out', SCAMMER_A);
    await tx('out', FRIEND);
    await recomputeBlockedForUser(userId);
    expect(await blockedCount()).toBe(1);
  });

  it('handles multiple blocked addresses (proves IN-list bind works for non-empty)', async () => {
    const db = getDb();
    await db.insert(contacts).values([
      { userId, address: SCAMMER_A, label: 'A', isBlocked: true },
      { userId, address: SCAMMER_B, label: 'B', isBlocked: true },
    ]);
    await tx('in',  SCAMMER_A);
    await tx('out', SCAMMER_B);
    await tx('in',  FRIEND);
    await recomputeBlockedForUser(userId);
    expect(await blockedCount()).toBe(2);
  });
});
