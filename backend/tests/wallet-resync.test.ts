import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import { getDb } from '../src/db/db.js';
import { transfers, syncStatus } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

const app = createApp();
let token = '';
let walletId = '';

const ADDR = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  // Disable real Helius calls — sync queue will fail, but the resync
  // endpoint's destructive part (wipe + clear cursor) runs synchronously
  // before the queue is touched, so we can still observe its effect.
  delete process.env['HELIUS_API_KEY'];
  await setupTestDb();

  const reg = await request(app)
    .post('/api/auth/register')
    .send({ email: 'r@example.com', password: 'secret123', name: 'R' });
  token = reg.body.token;

  const w = await request(app)
    .post('/api/wallets')
    .set('Authorization', `Bearer ${token}`)
    .send({ address: ADDR, label: 'Main' });
  walletId = w.body.id;

  const db = getDb();
  // Seed: a couple of transfers + a sync_status cursor that should be wiped.
  await db.insert(transfers).values([
    {
      userId: reg.body.user.id,
      walletId,
      signature: 'sig-a',
      blockTime: new Date('2026-04-01T00:00:00Z'),
      direction: 'in',
      fromAddress: 'OtherA',
      toAddress: ADDR,
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: 'USDC',
      amount: '100',
      amountRaw: '100000000',
      decimals: 6,
      type: 'TRANSFER',
      blockchain: 'solana',
      source: 'manual',
    },
    {
      userId: reg.body.user.id,
      walletId,
      signature: 'sig-b',
      blockTime: new Date('2026-04-02T00:00:00Z'),
      direction: 'out',
      fromAddress: ADDR,
      toAddress: 'OtherB',
      mint: 'So11111111111111111111111111111111111111111',
      symbol: 'SOL',
      amount: '1',
      amountRaw: '1000000000',
      decimals: 9,
      type: 'TRANSFER',
      blockchain: 'solana',
      source: 'manual',
    },
  ]);
  // Wallet creation may have already inserted a sync_status row — upsert.
  await db
    .insert(syncStatus)
    .values({
      userId: reg.body.user.id,
      walletId,
      status: 'synced',
      lastSignature: 'sig-a',
    })
    .onConflictDoUpdate({
      target: [syncStatus.userId, syncStatus.walletId],
      set: { status: 'synced', lastSignature: 'sig-a' },
    });
});

describe('POST /api/wallets/:id/resync', () => {
  it('rejects unauthenticated', async () => {
    const r = await request(app).post(`/api/wallets/${walletId}/resync`);
    expect(r.status).toBe(401);
  });

  it('returns 404 for a wallet not owned by the user', async () => {
    const reg2 = await request(app)
      .post('/api/auth/register')
      .send({ email: 'mallory@example.com', password: 'secret123', name: 'M' });
    const r = await request(app)
      .post(`/api/wallets/${walletId}/resync`)
      .set('Authorization', `Bearer ${reg2.body.token}`);
    expect(r.status).toBe(404);
  });

  it('wipes transfers and clears sync_status, then re-queues sync', async () => {
    const r = await request(app)
      .post(`/api/wallets/${walletId}/resync`)
      .set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.deletedTransfers).toBe(2);
    expect(r.body.status).toBe('queued');

    const db = getDb();
    const remainingTransfers = await db
      .select()
      .from(transfers)
      .where(eq(transfers.walletId, walletId));
    expect(remainingTransfers).toEqual([]);

    // The fire-and-forget sync queue may have already written a fresh
    // sync_status row by the time we read (it errors out without
    // HELIUS_API_KEY and persists status='error' with lastSignature=null).
    // What matters is that the *old* cursor is gone — a re-sync must
    // start from scratch, not resume after sig-a.
    const remainingStatus = await db
      .select()
      .from(syncStatus)
      .where(eq(syncStatus.walletId, walletId));
    for (const s of remainingStatus) expect(s.lastSignature).toBeNull();
  });
});
