/**
 * Admin endpoint for the additive APPROVE-drop rebuild (normalize fix 2ce61d4).
 *
 * The bug dropped real token legs on APPROVE/REVOKE-mistyped txs. The fix only
 * recovers them on a re-scan. This endpoint finds affected wallets (any with an
 * APPROVE/REVOKE tx) and, on apply, clears their sync cursors and enqueues a
 * deep sync — additive (INSERT ON CONFLICT DO NOTHING keeps notes/categories).
 *
 * GET  = dry run (preview affected wallets, no mutation)
 * POST = apply  (clear cursors + enqueue)
 *
 * Auth: reuses admin-role JWT. ADMIN_PASSWORD is set in tests/setup or here.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, syncStatus } from '../src/db/schema.js';

// Capture enqueueSync calls without running the real queue.
const enqueued: Array<{ userId: string; walletId: string; maxPagesOverride?: number }> = [];
vi.mock('../src/services/sync-queue.js', () => ({
  enqueueSync: (item: { userId: string; walletId: string; maxPagesOverride?: number }) => {
    enqueued.push(item);
    return { queued: true };
  },
}));

process.env['ADMIN_PASSWORD'] = 'test-admin-pw';
const { JWT_SECRET } = await import('../src/lib/jwt-secret.js');
const { createApp } = await import('../src/app.js');
const app = createApp();

const adminToken = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });

let userId = '';
let affectedWalletId = '';
let cleanWalletId = '';

beforeEach(async () => {
  await setupTestDb();
  enqueued.length = 0;
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'adminreb@test.local' }).returning({ id: users.id });
  userId = u!.id;

  const [wa] = await db.insert(wallets)
    .values({ userId, address: 'AffWa11et1111111111111111111111111111111111', label: 'aff', internal: true })
    .returning({ id: wallets.id });
  affectedWalletId = wa!.id;
  const [wc] = await db.insert(wallets)
    .values({ userId, address: 'CleanWa11et11111111111111111111111111111111', label: 'clean', internal: true })
    .returning({ id: wallets.id });
  cleanWalletId = wc!.id;

  // Affected wallet: has an APPROVE tx. Clean wallet: only a TRANSFER.
  await db.insert(transfers).values({
    userId, walletId: affectedWalletId, signature: 'sigApprove',
    direction: 'in', mint: 'MintX', amountRaw: '1', amount: '1', decimals: 0,
    fromAddress: 'x', toAddress: 'AffWa11et1111111111111111111111111111111111',
    blockTime: new Date(), type: 'APPROVE', txType: 'APPROVE',
  } as typeof transfers.$inferInsert);
  await db.insert(transfers).values({
    userId, walletId: cleanWalletId, signature: 'sigTransfer',
    direction: 'in', mint: 'MintX', amountRaw: '1', amount: '1', decimals: 0,
    fromAddress: 'x', toAddress: 'CleanWa11et11111111111111111111111111111111',
    blockTime: new Date(), type: 'TRANSFER', txType: 'TRANSFER',
  } as typeof transfers.$inferInsert);

  // Give the affected wallet a sync cursor so we can assert it gets cleared.
  await db.insert(syncStatus).values({
    userId, walletId: affectedWalletId, status: 'synced', lastSignature: 'sigApprove',
  } as typeof syncStatus.$inferInsert);
});

describe('GET /api/admin/rebuild-approve-dropped (dry run)', () => {
  it('lists only wallets with APPROVE/REVOKE txs, without mutating', async () => {
    const res = await request(app)
      .get('/api/admin/rebuild-approve-dropped')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.affectedCount).toBe(1);
    expect(res.body.wallets.map((w: { address: string }) => w.address))
      .toEqual(['AffWa11et1111111111111111111111111111111111']);
    // Dry run must NOT enqueue or clear cursors.
    expect(enqueued).toHaveLength(0);
    const [ss] = await getDb().select().from(syncStatus).where(eq(syncStatus.walletId, affectedWalletId));
    expect(ss).toBeDefined(); // cursor still there
  });

  it('rejects without an admin token', async () => {
    const res = await request(app).get('/api/admin/rebuild-approve-dropped');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/admin/rebuild-approve-dropped (apply)', () => {
  it('clears cursors and enqueues a deep sync for affected wallets only', async () => {
    const res = await request(app)
      .post('/api/admin/rebuild-approve-dropped')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ maxPages: 5000 });
    expect(res.status).toBe(200);
    expect(res.body.enqueued).toBe(1);

    // enqueued the affected wallet with the deep-sync override
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.walletId).toBe(affectedWalletId);
    expect(enqueued[0]!.maxPagesOverride).toBe(5000);

    // cursor cleared for the affected wallet
    const rows = await getDb().select().from(syncStatus).where(eq(syncStatus.walletId, affectedWalletId));
    expect(rows).toHaveLength(0);

    // transfers are NOT deleted (additive)
    const t = await getDb().select().from(transfers).where(eq(transfers.walletId, affectedWalletId));
    expect(t).toHaveLength(1);
  });
});
