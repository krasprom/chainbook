import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and, asc } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { rules as rulesTable, type Rule } from '../db/schema.js';
import { recomputeSpamForUser } from '../services/sync.js';

const router = Router();

const updateRuleSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.unknown()).optional(),
});

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const rows = await db
    .select()
    .from(rulesTable)
    .where(eq(rulesTable.userId, userId))
    .orderBy(asc(rulesTable.ruleType));
  res.json(rows.map(toPublic));
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = updateRuleSchema.parse(req.body);
    const db = getDb();

    const update: Partial<typeof rulesTable.$inferInsert> = {};
    if (body.enabled !== undefined) update.enabled = body.enabled;
    if (body.config !== undefined) update.config = body.config;
    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: 'No fields to update' });
      return;
    }

    const [rule] = await db
      .update(rulesTable)
      .set(update)
      .where(and(eq(rulesTable.id, req.params['id']!), eq(rulesTable.userId, userId)))
      .returning();
    if (!rule) {
      res.status(404).json({ error: 'Rule not found' });
      return;
    }
    // Spam-mint blocklist edit → flip is_spam on existing transfers so the
    // user sees the effect immediately. Empty price-table is fine: the
    // blocklist branch in spam-detector doesn't use prices.
    if (rule.ruleType === 'mark_spam_mint') {
      await recomputeSpamForUser(userId, { get: () => null });
    }
    res.json(toPublic(rule));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update rule error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function toPublic(r: Rule) {
  return {
    id: r.id,
    ruleType: r.ruleType,
    config: r.config,
    enabled: r.enabled,
  };
}

export default router;
