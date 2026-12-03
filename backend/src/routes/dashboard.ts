import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { eq, and, inArray } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets } from '../db/schema.js';
import {
  getHoldings,
  getTimeseries,
  getStake,
  getCounterparties,
  getDefiPositions,
  type DashboardRange,
  type DashboardMetric,
} from '../services/dashboard.js';
import { getSnapshot } from '../services/snapshot.js';

const router = Router();

const csv = z
  .string()
  .optional()
  .transform((v) => (v && v.length > 0 ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined));

const uuidArrayCsv = csv.pipe(z.array(z.string().uuid()).optional());
const mintArrayCsv = csv.pipe(z.array(z.string().min(32).max(80)).optional());

const holdingsQuery = z.object({
  walletIds: uuidArrayCsv,
});

const timeseriesQuery = z.object({
  metric: z.enum(['holdings', 'netflow']),
  range: z.enum(['30D', '3M', '9M', '1Y', 'ALL']),
  granularity: z.enum(['day', 'week', 'month']).optional(),
  dateFrom: z.string().datetime().optional(),
  dateTo: z.string().datetime().optional(),
  walletIds: uuidArrayCsv,
  mints: mintArrayCsv,
});

async function assertOwnsWallets(userId: string, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const rows = await getDb()
    .select({ id: wallets.id })
    .from(wallets)
    .where(and(eq(wallets.userId, userId), inArray(wallets.id, ids)));
  return rows.length === ids.length;
}

router.get('/holdings', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = holdingsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const ids = parsed.data.walletIds ?? [];
  if (ids.length > 0 && !(await assertOwnsWallets(userId, ids))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getHoldings(userId, ids.length > 0 ? ids : undefined);
  res.json(out);
});

router.get('/timeseries', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = timeseriesQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const { metric, range, granularity, dateFrom, dateTo, walletIds = [], mints } = parsed.data;
  if (walletIds.length > 0 && !(await assertOwnsWallets(userId, walletIds))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getTimeseries(userId, {
    metric: metric as DashboardMetric,
    range: range as DashboardRange,
    granularity,
    dateFrom: dateFrom ? new Date(dateFrom) : undefined,
    dateTo: dateTo ? new Date(dateTo) : undefined,
    walletIds: walletIds.length > 0 ? walletIds : undefined,
    mints,
  });
  res.json(out);
});

const counterpartiesQuery = z.object({
  walletIds: uuidArrayCsv,
  dateFrom: z.string().datetime().optional(),
  dateTo: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

router.get('/counterparties', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = counterpartiesQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const { walletIds = [], dateFrom, dateTo, limit } = parsed.data;
  if (walletIds.length > 0 && !(await assertOwnsWallets(userId, walletIds))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getCounterparties(userId, {
    walletIds: walletIds.length > 0 ? walletIds : undefined,
    dateFrom: dateFrom ? new Date(dateFrom) : undefined,
    dateTo: dateTo ? new Date(dateTo) : undefined,
    limit,
  });
  res.json(out);
});

router.get('/stake', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = holdingsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const ids = parsed.data.walletIds ?? [];
  if (ids.length > 0 && !(await assertOwnsWallets(userId, ids))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getStake(userId, ids.length > 0 ? ids : undefined);
  res.json(out);
});

router.get('/defi', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = holdingsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const ids = parsed.data.walletIds ?? [];
  if (ids.length > 0 && !(await assertOwnsWallets(userId, ids))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getDefiPositions(userId, ids.length > 0 ? ids : undefined);
  res.json(out);
});

const snapshotQuery = z.object({
  walletIds: uuidArrayCsv,
  // YYYY-MM-DD; we explicitly require date-only so the server controls the
  // end-of-day boundary. Reject anything with a time component.
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
});

router.get('/snapshot', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = snapshotQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const { date, walletIds = [] } = parsed.data;
  if (walletIds.length > 0 && !(await assertOwnsWallets(userId, walletIds))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  // Parse YYYY-MM-DD as UTC midnight (the service walks it forward to
  // end-of-day). Reject obviously-broken inputs (NaN, 1970 epoch) early
  // so we don't blast DefiLlama with garbage.
  const day = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.getUTCFullYear() < 2020) {
    res.status(400).json({ error: 'date out of range' });
    return;
  }
  const out = await getSnapshot(userId, {
    date: day,
    walletIds: walletIds.length > 0 ? walletIds : undefined,
  });
  res.json(out);
});

export default router;
