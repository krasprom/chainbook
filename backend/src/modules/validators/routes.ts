import { Router, type Request, type Response } from 'express';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../db/db.js';
import { validatorEpochs } from '../../db/schema.js';
import { isUuid } from '../../lib/validation.js';
import { heavyLimiter } from '../../middleware/rate-limit.js';
import { assertHeliusBudget } from '../../services/helius-budget.js';
import { userHasModule } from '../../services/module-registry.js';
import { FEATURE, FULL_EPOCH_SCAN_CREDITS } from './constants.js';
import { epochStartSlot } from './epoch-math.js';
import { rescanWindow } from './identity-reconcile.js';
import { withValidatorLock } from './lock.js';
import { getSyncPhase } from './phase.js';
import { getEpochRow, loadBundle } from './repo.js';
import { defaultValidatorSyncDeps, processEpoch } from './validator-sync.js';

type JobStatus = { status: 'running' | 'done' | 'error'; inserted?: number; error?: string };
const jobs = new Map<string, JobStatus>();
// A full-epoch scan costs ~43k credits: one at a time per user.
const scanningUsers = new Set<string>();

const router = Router();
router.param('id', (_req, res, next, id) => {
  if (!isUuid(id)) { res.status(400).json({ error: 'Invalid id: expected a UUID' }); return; }
  next();
});

const epochParam = z.coerce.number().int().min(0).max(100_000);
const walletParam = z.object({ wallet: z.enum(['vote', 'identity']) });
const big = (x: bigint | null) => (x == null ? null : x.toString());

// Frozen validators stay readable (spec: lapse = freeze).
router.get('/:id/epochs', async (req: Request, res: Response) => {
  const b = await loadBundle(req.auth!.userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  const rows = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.validatorId, b.validator.id)).orderBy(asc(validatorEpochs.epoch));
  res.json(rows.map((r) => ({
    epoch: r.epoch, status: r.status, source: r.source, processedAt: r.processedAt,
    inflationLamports: big(r.inflationLamports), mevLamports: big(r.mevLamports), blockRewardLamports: big(r.blockRewardLamports),
    voteCostLamports: big(r.voteCostLamports), voteResidualLamports: big(r.voteResidualLamports), identityResidualLamports: big(r.identityResidualLamports),
  })));
});

// The Settings page polls this every few seconds while a bundle syncs; one RPC epoch lookup per minute serves them all.
const EPOCH_INFO_TTL_MS = 60_000;
let epochInfoCache: { epoch: number; at: number } | null = null;
async function currentEpoch(): Promise<number> {
  if (epochInfoCache && Date.now() - epochInfoCache.at < EPOCH_INFO_TTL_MS) return epochInfoCache.epoch;
  const { epoch } = await defaultValidatorSyncDeps().rpc.getEpochInfo();
  epochInfoCache = { epoch, at: Date.now() };
  return epoch;
}

/** Sync progress of the bundle: terminal (done/partial) epochs against the [firstEpoch, lastClosed] range the sync walks. */
router.get('/:id/progress', async (req: Request, res: Response) => {
  const b = await loadBundle(req.auth!.userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  const lastClosed = (await currentEpoch()) - 1;
  const rows = await getDb().select({ epoch: validatorEpochs.epoch, status: validatorEpochs.status }).from(validatorEpochs).where(eq(validatorEpochs.validatorId, b.validator.id));
  const terminalRows = rows.filter((r) => r.status === 'done' || r.status === 'partial');
  const firstEpoch = b.validator.firstEpoch;
  res.json({
    firstEpoch,
    lastClosed,
    total: firstEpoch == null ? null : Math.max(0, lastClosed - firstEpoch + 1),
    terminal: terminalRows.length,
    lowestTerminal: terminalRows.length ? Math.min(...terminalRows.map((r) => r.epoch)) : null,
    highestTerminal: terminalRows.length ? Math.max(...terminalRows.map((r) => r.epoch)) : null,
    partial: rows.filter((r) => r.status === 'partial').length,
    pending: rows.filter((r) => r.status === 'retry' || r.status === 'error').length,
    phase: getSyncPhase(b.validator.id),
  });
});

router.get('/:id/epochs/:epoch/scan-estimate', async (req: Request, res: Response) => {
  epochParam.parse(req.params['epoch']);
  const b = await loadBundle(req.auth!.userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  res.json({ credits: FULL_EPOCH_SCAN_CREDITS });
});

router.get('/:id/epochs/:epoch/scan', async (req: Request, res: Response) => {
  const w = walletParam.safeParse(req.query);
  if (!w.success) { res.status(400).json({ error: 'wallet must be vote|identity' }); return; }
  const epoch = epochParam.parse(req.params['epoch']);
  const b = await loadBundle(req.auth!.userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  res.json(jobs.get(`${b.validator.id}:${epoch}:${w.data.wallet}`) ?? { status: 'idle' });
});

router.post('/:id/epochs/:epoch/scan', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const epoch = epochParam.parse(req.params['epoch']);
  const { wallet } = walletParam.parse(req.body);
  if (!(await userHasModule(userId, FEATURE))) { res.status(422).json({ error: 'validator_requires_plan' }); return; }
  const b = await loadBundle(userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  // Only already-processed (hence closed) epochs: reprocessing an open epoch would settle it terminal too early.
  const here = await getEpochRow(b.validator.id, epoch);
  if (!here) { res.status(404).json({ error: 'epoch_not_processed' }); return; }
  if (scanningUsers.has(userId)) { res.status(409).json({ error: 'scan_in_progress' }); return; }
  const key = `${b.validator.id}:${epoch}:${wallet}`;
  scanningUsers.add(userId);
  jobs.set(key, { status: 'running' });
  res.status(202).json({ status: 'running' });

  void (async () => {
    try {
      assertHeliusBudget();
      const deps = defaultValidatorSyncDeps();
      const target = wallet === 'vote' ? b.vote : b.identity;
      // Same lock as validatorSync: concurrent epoch rewrites would duplicate synthetic rows.
      const inserted = await withValidatorLock(b.validator.id, async () => {
        const prev = await getEpochRow(b.validator.id, epoch - 1);
        const from = wallet === 'vote' ? (prev?.voteEffectiveSlot ?? epochStartSlot(epoch)) + 1 : epochStartSlot(epoch);
        const to = wallet === 'vote' ? (here.voteEffectiveSlot ?? epochStartSlot(epoch + 1)) : epochStartSlot(epoch + 1) - 1;
        const r = await rescanWindow(userId, b, target, from, to, deps);
        const { epoch: current } = await deps.rpc.getEpochInfo();
        await processEpoch(userId, b, epoch, { lastClosed: current - 1, startEpoch: b.validator.firstEpoch ?? epoch }, deps);
        return r.inserted;
      });
      jobs.set(key, { status: 'done', inserted });
    } catch (err) {
      jobs.set(key, { status: 'error', error: err instanceof Error ? err.message : String(err) });
    } finally {
      scanningUsers.delete(userId);
    }
  })();
});

export default router;
