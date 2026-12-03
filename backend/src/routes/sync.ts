import { Router, Request, Response } from 'express';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets, syncStatus, transfers } from '../db/schema.js';
import { enqueueSync } from '../services/sync-queue.js';
import { getWalletsFreshness } from '../services/freshness.js';
import { reclassifyUnknown } from '../lib/unknown-tx-classifier.js';
import { isUuid } from '../lib/validation.js';
import type { EnhancedTransaction } from '../adapters/helius-types.js';

const router = Router();

// ─── POST /api/sync ─────────────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const walletId = req.body?.walletId as string | undefined;
  const db = getDb();

  if (walletId !== undefined && !isUuid(walletId)) {
    res.status(400).json({ error: 'Invalid walletId: expected a UUID' });
    return;
  }

  if (walletId) {
    const [wallet] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(and(eq(wallets.id, walletId), eq(wallets.userId, userId)));
    if (!wallet) {
      res.status(404).json({ error: 'Wallet not found' });
      return;
    }
    await enqueueSync({ userId, walletId }).marked;
    res.json({ status: 'queued', walletId });
    return;
  }

  // Sync all user's wallets
  const rows = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  await Promise.all(rows.map((w) => enqueueSync({ userId, walletId: w.id }).marked));
  res.json({ status: 'queued', walletIds: rows.map((w) => w.id) });
});

// ─── GET /api/sync/status ───────────────────────────────────────────────────

router.get('/status', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();

  const statuses = await db
    .select({
      walletId: syncStatus.walletId,
      status: syncStatus.status,
      lastSyncedAt: syncStatus.lastSyncedAt,
      errorMessage: syncStatus.errorMessage,
    })
    .from(syncStatus)
    .where(eq(syncStatus.userId, userId));

  const isSyncing = statuses.some((s) => s.status === 'syncing');
  const lastSyncedAt =
    statuses
      .filter((s) => s.lastSyncedAt)
      .map((s) => s.lastSyncedAt as Date)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

  res.json({
    status: isSyncing ? 'syncing' : 'synced',
    lastSyncedAt: lastSyncedAt?.toISOString() ?? null,
    wallets: statuses.map((s) => ({
      walletId: s.walletId,
      status: s.status,
      lastSyncedAt: s.lastSyncedAt?.toISOString() ?? null,
      errorMessage: s.errorMessage,
    })),
  });
});

// ─── GET /api/sync/freshness ────────────────────────────────────────────────
//
// Is there on-chain activity newer than the loaded ledger, per wallet?
// Cheap by design (limit-1 signature probe, 60s cache) — see
// services/freshness.ts. Frontend calls it on Transfers mount and after a
// sync completes, not on a poll loop.
router.get('/freshness', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  res.json({ wallets: await getWalletsFreshness(userId) });
});

// ─── POST /api/sync/reclassify-unknown ─────────────────────────────────────
//
// Re-runs the UNKNOWN classifier over historical rows. Useful when the rules
// in lib/unknown-tx-classifier.ts get tightened — existing rows update in
// place without a full resync.
router.post('/reclassify-unknown', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const rows = await db
    .select({
      id: transfers.id,
      type: transfers.type,
      rawData: transfers.rawData,
    })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.type, 'UNKNOWN')));

  let updated = 0;
  for (const row of rows) {
    const tx = row.rawData as EnhancedTransaction | null;
    if (!tx) continue;
    const hasMovement =
      (tx.nativeTransfers?.length ?? 0) > 0 || (tx.tokenTransfers?.length ?? 0) > 0;
    const promoted = reclassifyUnknown(tx, { hasMovement });
    if (promoted && promoted !== row.type) {
      await db.update(transfers).set({ type: promoted }).where(eq(transfers.id, row.id));
      updated += 1;
    }
  }
  res.json({ scanned: rows.length, updated });
});

export default router;
