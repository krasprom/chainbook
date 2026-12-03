/**
 * Block-list endpoints — convenience over /api/contacts when the caller
 * just wants to block / unblock an address without picking a label.
 */
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and, asc } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { contacts } from '../db/schema.js';
import { blockAddress, unblockAddress } from '../services/blocklist.js';

const router = Router();

const blockSchema = z.object({
  address: z.string().min(32).max(64),
  label: z.string().min(1).max(80).optional(),
});

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const rows = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.userId, userId), eq(contacts.isBlocked, true)))
    .orderBy(asc(contacts.label));
  res.json({
    data: rows.map((c) => ({
      id: c.id,
      address: c.address,
      label: c.label,
      blockedAt: c.updatedAt.toISOString(),
    })),
    total: rows.length,
  });
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = blockSchema.parse(req.body);
    await blockAddress(userId, body.address, body.label);
    res.status(201).json({ status: 'blocked', address: body.address });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    const message = err instanceof Error ? err.message : 'Failed to block address';
    res.status(400).json({ error: message });
  }
});

router.delete('/:address', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const address = req.params['address']!;
  await unblockAddress(userId, address);
  res.status(204).send();
});

export default router;
