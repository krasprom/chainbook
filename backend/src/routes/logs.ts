import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, gte } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { appLogs, type AppLog } from '../db/schema.js';

const router = Router();

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  level: z.enum(['info', 'warn', 'error']).optional(),
  since: z.coerce.date().optional(),
});

function toPublic(r: AppLog) {
  return {
    id: r.id,
    walletId: r.walletId,
    level: r.level,
    eventKind: r.eventKind,
    message: r.message,
    context: r.context,
    createdAt: r.createdAt,
  };
}

async function fetchRows(userId: string, q: z.infer<typeof querySchema>): Promise<AppLog[]> {
  const db = getDb();
  const clauses = [eq(appLogs.userId, userId)];
  if (q.level) clauses.push(eq(appLogs.level, q.level));
  if (q.since) clauses.push(gte(appLogs.createdAt, q.since));
  return db
    .select()
    .from(appLogs)
    .where(and(...clauses))
    .orderBy(desc(appLogs.createdAt))
    .limit(q.limit);
}

router.get('/', async (req: Request, res: Response) => {
  const q = querySchema.parse(req.query);
  const rows = await fetchRows(req.auth!.userId, q);
  res.json({ data: rows.map(toPublic) });
});

router.get('/export', async (req: Request, res: Response) => {
  // Force limit to max so export captures all rows up to the cap.
  const q = querySchema.parse({ ...req.query, limit: 5000 });
  const rows = await fetchRows(req.auth!.userId, q);
  const body = rows
    .map((r) => `${r.createdAt.toISOString()}  [${r.level.toUpperCase()}]  ${r.message}`)
    .join('\n');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="chainbook-activity-log.txt"');
  res.send(body + '\n');
});

router.delete('/', async (req: Request, res: Response) => {
  const db = getDb();
  const deleted = await db.delete(appLogs).where(eq(appLogs.userId, req.auth!.userId)).returning();
  res.json({ deleted: deleted.length });
});

export default router;
