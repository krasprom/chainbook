import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, syncStatus } from '../src/db/schema.js';

// The sync itself never finishes here: only the status written before it starts matters.
const syncMock = vi.fn(() => new Promise<never>(() => {}));
vi.mock('../src/services/sync.js', () => ({ syncWallet: (...a: unknown[]) => syncMock(...a) }));
const { enqueueSync } = await import('../src/services/sync-queue.js');

let userId = '';
let walletId = '';
let secondId = '';
beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'q@x.io' }).returning();
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT', label: 'Main' }).returning();
  walletId = w!.id;
  const [w2] = await db.insert(wallets).values({ userId, address: '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574', label: 'Second' }).returning();
  secondId = w2!.id;
});

const statusOf = async (id: string) => (await getDb().select().from(syncStatus).where(eq(syncStatus.walletId, id)))[0]?.status ?? null;

describe('enqueueSync', () => {
  it('marks the wallet syncing before the queue picks the job up, so a status poll right after the request sees it', async () => {
    const r = enqueueSync({ userId, walletId });
    expect(r.queued).toBe(true);
    await r.marked;
    const [row] = await getDb().select().from(syncStatus).where(eq(syncStatus.walletId, walletId));
    expect(row).toMatchObject({ status: 'syncing', errorMessage: null });
  });

  it('marks a wallet syncing even while the user\'s only slot is taken by another wallet (Sync all: every row lights up at once)', async () => {
    const first = enqueueSync({ userId, walletId });
    await first.marked;
    // Let the queue start the first sync (it never finishes), then queue the second one behind the per-user gate.
    await new Promise((r) => setTimeout(r, 20));
    const second = enqueueSync({ userId, walletId: secondId });
    await second.marked;
    expect(await statusOf(secondId)).toBe('syncing');
  });
});
