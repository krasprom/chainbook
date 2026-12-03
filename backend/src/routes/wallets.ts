import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and, desc, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets, validators, syncStatus, transfers, walletDroppedSigs, ataSyncCursors, type Wallet } from '../db/schema.js';
import { enqueueSync } from '../services/sync-queue.js';
import { getWalletDriftForUser } from '../services/wallet-drift.js';
import { startBackfillJob, getBackfillJob } from '../services/backfill-jobs.js';
import { checkWalletEligibility, type EligibilityResult } from '../services/wallet-import-guard.js';
import {
  featureForKind,
  getValidatorImportHook,
  getWalletKindHandler,
  userHasModule,
} from '../services/module-registry.js';
import { WALLET_COLOR_NAMES } from '../lib/wallet-colors.js';
import { isUuid } from '../lib/validation.js';
import { heavyLimiter } from '../middleware/rate-limit.js';

const router = Router();

// Reject a non-uuid :id before any handler runs, so it never reaches a uuid
// column as a malformed string (which pg rejects, crashing the async handler).
router.param('id', (_req, res, next, id) => {
  if (!isUuid(id)) {
    res.status(400).json({ error: 'Invalid id: expected a UUID' });
    return;
  }
  next();
});

const colorSchema = z.enum(WALLET_COLOR_NAMES as unknown as [string, ...string[]]);

// A wallet label is either plaintext (short UX cap) or a client-side encryption
// envelope `enc:v1:<b64url>`. The envelope is ~60+ chars even for a short label,
// so the plaintext cap must not reject it when label encryption is on — else
// creating/renaming a wallet 400s the moment encryption is enabled. (CRYPTO-001)
export const walletLabelSchema = z
  .string()
  .min(1)
  .refine((s) => (s.startsWith('enc:v1:') ? s.length <= 8192 : s.length <= 40), {
    message: 'Label too long (max 40 chars, or a client-encryption envelope)',
  });

const createWalletSchema = z.object({
  address: z.string().min(32).max(64),
  label: walletLabelSchema,
  color: colorSchema.default('slate'),
  blockchain: z.enum(['solana']).default('solana'),
  internal: z.boolean().optional(),
  asValidator: z.boolean().optional(),
});

const updateWalletSchema = z.object({
  label: walletLabelSchema.optional(),
  color: colorSchema.optional(),
  internal: z.boolean().optional(),
});

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  // Subquery per row to surface ledger-coverage in the UI ("Data from
  // {earliestTransferTime}" + transferCount). Both signals help the user
  // decide whether to trigger a deeper resync — important UX once we're
  // a multi-tenant SaaS where users compare what they expect vs what we
  // pulled. Cheap: indexed lookup on (wallet_id) per row, single round-trip.
  const rows = await db
    .select({
      id: wallets.id,
      userId: wallets.userId,
      address: wallets.address,
      label: wallets.label,
      color: wallets.color,
      blockchain: wallets.blockchain,
      internal: wallets.internal,
      kind: wallets.kind,
      validatorId: wallets.validatorId,
      lastSyncedAt: wallets.lastSyncedAt,
      createdAt: wallets.createdAt,
      earliestTransferTime: sql<Date | null>`(SELECT MIN(block_time) FROM transfers WHERE wallet_id = ${wallets.id})`,
      transferCount: sql<number>`(SELECT COUNT(*)::int FROM transfers WHERE wallet_id = ${wallets.id})`,
    })
    .from(wallets)
    .where(eq(wallets.userId, userId))
    .orderBy(desc(wallets.createdAt));
  res.json(rows.map(toPublic));
});

// Drift detector: per-wallet comparison of reconstructed SOL balance
// (visible transfers) vs current on-chain SOL. Flags wallets where the
// gap is > DRIFT_THRESHOLD_SOL — typical signal that the pre-#150
// dedup_key bug dropped legs and a Force Resync would help.
router.get('/drift', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  try {
    const drift = await getWalletDriftForUser(userId);
    res.json(drift);
  } catch (err) {
    console.error('Drift detector error:', err);
    res.status(500).json({ error: 'Failed to compute drift' });
  }
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = createWalletSchema.parse(req.body);
    const db = getDb();

    const [existing] = await db
      .select({ id: wallets.id })
      .from(wallets)
      .where(
        and(
          eq(wallets.userId, userId),
          eq(wallets.address, body.address),
          eq(wallets.blockchain, body.blockchain),
        ),
      );
    if (existing) {
      res.status(409).json({ error: 'Wallet already added' });
      return;
    }

    // Per-user wallet cap. Each wallet drives ongoing paid Helius sync, so an
    // unbounded count is a cost-amplification vector. Checked BEFORE the
    // eligibility preflight, which itself spends a Helius call. Env-overridable.
    const maxWallets = Number(process.env['MAX_WALLETS_PER_USER'] ?? 50);
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(wallets)
      .where(eq(wallets.userId, userId));
    if (count >= maxWallets) {
      res.status(422).json({ error: 'wallet_limit_reached', limit: maxWallets });
      return;
    }

    // Preflight guard: validator vote/identity accounts and HFT bots
    // generate orders of magnitude more tx than chainbook's sync budget
    // can keep up with — accept them and the user sees a half-built
    // ledger they can't act on. See wallet-import-guard.ts.
    let eligibility: EligibilityResult;
    try {
      eligibility = await checkWalletEligibility(body.address);
    } catch (err) {
      console.error('Wallet eligibility check failed:', err);
      res.status(503).json({ error: 'wallet_check_unavailable' });
      return;
    }
    if (!eligibility.ok) {
      if (eligibility.reason === 'validator') {
        const hook = getValidatorImportHook();
        if (!hook || !(await userHasModule(userId, 'validators'))) {
          res.status(422).json({ error: 'validator_requires_plan', validator: eligibility.validator });
          return;
        }
        if (!body.asValidator) {
          res.status(422).json({ error: 'wallet_is_validator', validator: eligibility.validator });
          return;
        }
        // A validator imports as two wallets (vote + identity).
        if (count + 2 > maxWallets) {
          res.status(422).json({ error: 'wallet_limit_reached', limit: maxWallets });
          return;
        }
        const r = await hook({ userId, label: body.label, color: body.color, validator: eligibility.validator });
        res.status(r.status).json(r.body);
        return;
      }
      res.status(422).json({
        error: 'wallet_ineligible',
        reason: eligibility.reason,
        details: eligibility.details,
      });
      return;
    }

    const [wallet] = await db
      .insert(wallets)
      .values({
        userId,
        address: body.address,
        label: body.label,
        color: body.color,
        blockchain: body.blockchain,
        internal: body.internal ?? true,
      })
      .returning();
    if (!wallet) {
      res.status(500).json({ error: 'Failed to create wallet' });
      return;
    }

    await db
      .insert(syncStatus)
      .values({ userId, walletId: wallet.id, status: 'syncing' })
      .onConflictDoUpdate({
        target: [syncStatus.userId, syncStatus.walletId],
        set: { status: 'syncing', updatedAt: new Date() },
      });

    enqueueSync({ userId, walletId: wallet.id });

    res.status(201).json(toPublic(wallet));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Create wallet error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = updateWalletSchema.parse(req.body);
    const db = getDb();

    const update: Partial<typeof wallets.$inferInsert> = {};
    if (body.label !== undefined) update.label = body.label;
    if (body.color !== undefined) update.color = body.color;
    if (body.internal !== undefined) update.internal = body.internal;

    if (Object.keys(update).length === 0) {
      const [existing] = await db
        .select()
        .from(wallets)
        .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
      if (!existing) {
        res.status(404).json({ error: 'Wallet not found' });
        return;
      }
      res.json(toPublic(existing));
      return;
    }

    const [wallet] = await db
      .update(wallets)
      .set(update)
      .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)))
      .returning();
    if (!wallet) {
      res.status(404).json({ error: 'Wallet not found' });
      return;
    }
    res.json(toPublic(wallet));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update wallet error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select({ id: wallets.id, validatorId: wallets.validatorId })
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  // A validator is one object over two wallets: deleting either removes both (cascade).
  if (wallet.validatorId) {
    await db.delete(validators).where(and(eq(validators.id, wallet.validatorId), eq(validators.userId, userId)));
  } else {
    await db.delete(wallets).where(and(eq(wallets.id, wallet.id), eq(wallets.userId, userId)));
  }
  res.status(204).send();
});

router.post('/:id/sync', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select()
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  const result = enqueueSync({ userId, walletId: wallet.id });
  await result.marked;
  res.json({
    status: result.queued ? 'queued' : 'already_running',
    walletId: wallet.id,
  });
});

// Validator wallets are rebuilt by their module, not by the signature walk.
async function resetViaModule(userId: string, wallet: Wallet, res: Response): Promise<boolean> {
  if (wallet.kind === 'wallet') return false;
  const feature = featureForKind(wallet.kind);
  const handler = getWalletKindHandler(wallet.kind);
  if (!feature || !handler || !(await userHasModule(userId, feature))) {
    res.status(422).json({ error: 'validator_requires_plan' });
    return true;
  }
  await handler.reset(userId, wallet);
  const result = enqueueSync({ userId, walletId: wallet.id });
  res.json({ status: result.queued ? 'queued' : 'already_running', walletId: wallet.id, deletedTransfers: 0 });
  return true;
}

// Force-resync: wipe persisted transfers for this wallet and re-fetch
// from scratch. Use to recover from data corruption such as the pre-0011
// dedup_key drift, where multi-leg swap rows were silently discarded on
// ON CONFLICT DO NOTHING. Destructive — manual notes / category
// assignments on this wallet's transfers are lost (CASCADE / SET NULL).
router.post('/:id/resync', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select()
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  if (await resetViaModule(userId, wallet, res)) return;
  const deleted = await db
    .delete(transfers)
    .where(and(eq(transfers.walletId, wallet.id), eq(transfers.userId, userId)))
    .returning({ id: transfers.id });
  await db
    .delete(syncStatus)
    .where(and(eq(syncStatus.walletId, wallet.id), eq(syncStatus.userId, userId)));
  // Drop the negative cache + ATA high-water marks too — a rebuild re-decides
  // every sig and must re-walk each ATA's full history from scratch.
  await db
    .delete(walletDroppedSigs)
    .where(eq(walletDroppedSigs.walletId, wallet.id));
  await db
    .delete(ataSyncCursors)
    .where(eq(ataSyncCursors.walletId, wallet.id));
  const result = enqueueSync({ userId, walletId: wallet.id });
  res.json({
    status: result.queued ? 'queued' : 'already_running',
    walletId: wallet.id,
    deletedTransfers: deleted.length,
  });
});

// Force-collect-all: same as /resync but with a large maxPages override
// (5000 = 500k tx — covers years of history even for whale wallets) so
// the ledger reconstruction matches what's actually on chain. Surfaced
// in the wallet menu as a separate option from Rebuild because it can
// take 10-30 minutes for very active wallets and bypasses the routine
// SYNC_MAX_PAGES guardrail. Same destructive semantics — notes and
// category assignments on this wallet's transfers are wiped.
const FORCE_COLLECT_MAX_PAGES = 5000;
router.post('/:id/full-resync', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select()
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  if (await resetViaModule(userId, wallet, res)) return;
  const deleted = await db
    .delete(transfers)
    .where(and(eq(transfers.walletId, wallet.id), eq(transfers.userId, userId)))
    .returning({ id: transfers.id });
  await db
    .delete(syncStatus)
    .where(and(eq(syncStatus.walletId, wallet.id), eq(syncStatus.userId, userId)));
  await db
    .delete(walletDroppedSigs)
    .where(eq(walletDroppedSigs.walletId, wallet.id));
  await db
    .delete(ataSyncCursors)
    .where(eq(ataSyncCursors.walletId, wallet.id));
  const result = enqueueSync({
    userId,
    walletId: wallet.id,
    maxPagesOverride: FORCE_COLLECT_MAX_PAGES,
  });
  res.json({
    status: result.queued ? 'queued' : 'already_running',
    walletId: wallet.id,
    deletedTransfers: deleted.length,
    maxPagesOverride: FORCE_COLLECT_MAX_PAGES,
  });
});

// Backfill `transfers.price_usd` for rows that landed with NULL — most
// commonly fresh tx'es where DefiLlama hadn't indexed the block yet.
// Unbounded sweep across the wallet's full history; the routine sync
// pipeline only re-tries the last 30 days. Non-destructive.
// Start a background price-backfill sweep and return 202 immediately — the full
// sweep can take minutes (many DefiLlama buckets), so we must NOT hold the
// request open. Clients poll GET /:id/backfill-prices/status for the result.
router.post('/:id/backfill-prices', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select()
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  const job = startBackfillJob(userId, wallet.id);
  res.status(202).json({ walletId: wallet.id, status: job.status, startedAt: job.startedAt });
});

router.get('/:id/backfill-prices/status', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  const job = getBackfillJob(userId, wallet.id);
  // No record → nothing has run (or it was swept). Report idle so the client
  // doesn't poll forever.
  if (!job) {
    res.json({ walletId: wallet.id, status: 'idle' });
    return;
  }
  res.json({
    walletId: wallet.id,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? null,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  });
});

function toPublic(
  w: Wallet & { earliestTransferTime?: Date | string | null; transferCount?: number },
) {
  return {
    id: w.id,
    address: w.address,
    label: w.label,
    color: w.color,
    blockchain: w.blockchain,
    internal: w.internal,
    kind: w.kind,
    validatorId: w.validatorId,
    lastSyncedAt: w.lastSyncedAt?.toISOString() ?? null,
    createdAt: w.createdAt.toISOString(),
    // Optional — only populated by the list endpoint's subquery. Single-
    // wallet endpoints (create, rename) return without them and the
    // frontend gracefully falls back to "—".
    earliestTransferTime: w.earliestTransferTime
      ? (w.earliestTransferTime instanceof Date
          ? w.earliestTransferTime.toISOString()
          : w.earliestTransferTime)
      : null,
    transferCount: typeof w.transferCount === 'number' ? w.transferCount : null,
  };
}

export default router;
