import { describe, it, expect, beforeEach } from 'vitest';
import { lt } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, appLogs } from '../src/db/schema.js';
import { clientLog, _resetLogInsertCounterForTests } from '../src/services/activity-log.js';

let userId = '';
let walletId = '';

beforeEach(async () => {
  await setupTestDb();
  _resetLogInsertCounterForTests();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'log@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'Aaa', label: 'Main wallet', color: 'slate' })
    .returning();
  walletId = w!.id;
});

describe('clientLog', () => {
  it('writes exactly one row with the rendered level/message/kind', async () => {
    await clientLog(userId, walletId, { kind: 'sync_completed', transfersFound: 10, newTransfers: 2 });
    const db = getDb();
    const rows = await db.select().from(appLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId,
      walletId,
      level: 'info',
      eventKind: 'sync_completed',
      message: 'Sync finished — 10 transfers scanned, 2 new',
    });
  });

  it('accepts a null walletId (user-scoped event)', async () => {
    await clientLog(userId, null, { kind: 'prices_missing', count: 4 });
    const db = getDb();
    const rows = await db.select().from(appLogs);
    expect(rows[0]!.walletId).toBeNull();
  });

  it('sweeps rows older than the retention window on the sweep tick', async () => {
    const db = getDb();
    // Seed an ancient row directly.
    await db.insert(appLogs).values({
      userId, walletId, level: 'info', eventKind: 'sync_started', message: 'old',
      createdAt: new Date(Date.now() - 90 * 24 * 3600 * 1000),
    });
    // Force the next write to be a sweep tick.
    process.env['APP_LOGS_SWEEP_EVERY'] = '1';
    _resetLogInsertCounterForTests();
    await clientLog(userId, walletId, { kind: 'sync_started', wallet: 'Main wallet' });
    const remaining = await db.select().from(appLogs).where(lt(appLogs.createdAt, new Date(Date.now() - 60 * 24 * 3600 * 1000)));
    expect(remaining).toHaveLength(0); // ancient row swept
    delete process.env['APP_LOGS_SWEEP_EVERY'];
  });
});
