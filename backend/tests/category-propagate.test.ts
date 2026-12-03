import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';
import {
  users, wallets, transfers,
  categoryTrees, categories, categoryAssignments,
} from '../src/db/schema.js';

let token = '';
let userId = '';
let walletId = '';
let categoryId = '';

const COUNTERPARTY = 'CounterpartyAddr1234567890ABCDEFGHIJKLMNOPQR';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'p@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  token = signToken({ userId, email: 'p@example.com' });
  const [w] = await db.insert(wallets).values({ userId, address: 'MyWalletAddrXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX', label: 'Main', color: 'slate' }).returning();
  walletId = w!.id;
  const [tree] = await db.insert(categoryTrees).values({ userId, name: 'Personal', treeType: 'custom' }).returning();
  const [cat] = await db.insert(categories).values({ treeId: tree!.id, name: 'Salary' }).returning();
  categoryId = cat!.id;
});

async function tx(over: Partial<typeof transfers.$inferInsert> = {}): Promise<string> {
  const db = getDb();
  const [r] = await db.insert(transfers).values({
    userId, walletId,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date(),
    direction: 'in',
    fromAddress: COUNTERPARTY, toAddress: 'MyWalletAddrXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    symbol: 'USDC', amount: '100', amountRaw: '100000000', decimals: 6,
    type: 'TRANSFER', blockchain: 'solana', source: 'manual',
    ...over,
  }).returning();
  return r!.id;
}

describe('PUT /api/transfers/:id — category propagation to counterparty', () => {
  it('mirrors a category assignment onto sibling TRANSFERs from the same counterparty', async () => {
    const sourceId   = await tx();
    const sibling1Id = await tx();
    const sibling2Id = await tx({ direction: 'out', fromAddress: 'MyWalletAddrXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX', toAddress: COUNTERPARTY });
    const otherCpId  = await tx({ fromAddress: 'OtherAddrZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ' });

    const app = createApp();
    const res = await request(app)
      .put(`/api/transfers/${sourceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ categoryIds: [categoryId] });
    expect(res.status).toBe(200);

    const db = getDb();
    const assignments = await db
      .select({ transferId: categoryAssignments.transferId })
      .from(categoryAssignments)
      .where(eq(categoryAssignments.categoryId, categoryId));
    const assigned = new Set(assignments.map((a) => a.transferId));
    expect(assigned.has(sourceId)).toBe(true);
    expect(assigned.has(sibling1Id)).toBe(true);   // same counterparty, direction='in'
    expect(assigned.has(sibling2Id)).toBe(true);   // same counterparty, direction='out'
    expect(assigned.has(otherCpId)).toBe(false);   // different counterparty — untouched
  });

  it('does NOT propagate when source transfer is a SWAP', async () => {
    const sourceId  = await tx({ type: 'SWAP', fromAddress: 'JupiterPDAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    const siblingId = await tx({ type: 'SWAP', fromAddress: 'JupiterPDAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    const app = createApp();
    await request(app)
      .put(`/api/transfers/${sourceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ categoryIds: [categoryId] });
    const db = getDb();
    const sibAssignments = await db
      .select({ id: categoryAssignments.transferId })
      .from(categoryAssignments)
      .where(eq(categoryAssignments.transferId, siblingId));
    expect(sibAssignments).toHaveLength(0);
  });

  it('does NOT propagate when categoryIds is an empty list (clear)', async () => {
    const sourceId  = await tx({ fromAddress: 'ClearTestAddrxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    const siblingId = await tx({ fromAddress: 'ClearTestAddrxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    const db = getDb();
    // Pre-assign a category to the sibling — it must stay after the clear.
    await db.insert(categoryAssignments).values({ transferId: siblingId, categoryId });
    const app = createApp();
    await request(app)
      .put(`/api/transfers/${sourceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ categoryIds: [] });
    const remaining = await db
      .select({ id: categoryAssignments.transferId })
      .from(categoryAssignments)
      .where(eq(categoryAssignments.transferId, siblingId));
    expect(remaining).toHaveLength(1);
  });
});
