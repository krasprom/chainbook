/**
 * Category endpoints (SPEC §4.5). Tree-level CRUD lives in routes/category-trees.ts.
 *
 *   POST   /api/categories       → create category
 *   PUT    /api/categories/:id   → rename / re-parent / re-sort
 *   DELETE /api/categories/:id   → delete category (cascades to assignments)
 */
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { categories, categoryTrees, type Category } from '../db/schema.js';
import { isUuid } from '../lib/validation.js';

const router = Router();

// Reject a non-uuid :id before any handler runs (pg rejects bad uuids → would
// crash the async handler).
router.param('id', (_req, res, next, id) => {
  if (!isUuid(id)) {
    res.status(400).json({ error: 'Invalid id: expected a UUID' });
    return;
  }
  next();
});

const createCategorySchema = z.object({
  treeId: z.string().uuid(),
  parentId: z.string().uuid().optional(),
  name: z.string().min(1),
});

const updateCategorySchema = z.object({
  name: z.string().min(1).optional(),
  parentId: z.string().uuid().nullable().optional(),
  sortOrder: z.number().int().optional(),
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = createCategorySchema.parse(req.body);
    const db = getDb();

    const [tree] = await db
      .select({ id: categoryTrees.id })
      .from(categoryTrees)
      .where(and(eq(categoryTrees.id, body.treeId), eq(categoryTrees.userId, userId)));
    if (!tree) {
      res.status(404).json({ error: 'Category tree not found' });
      return;
    }

    const [category] = await db
      .insert(categories)
      .values({
        treeId: body.treeId,
        parentId: body.parentId ?? null,
        name: body.name,
      })
      .returning();
    if (!category) {
      res.status(500).json({ error: 'Failed to create category' });
      return;
    }
    res.status(201).json(toPublic(category));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Create category error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = updateCategorySchema.parse(req.body);
    const db = getDb();

    const [existing] = await db
      .select({ id: categories.id })
      .from(categories)
      .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
      .where(and(eq(categories.id, req.params['id']!), eq(categoryTrees.userId, userId)));
    if (!existing) {
      res.status(404).json({ error: 'Category not found' });
      return;
    }

    const update: Partial<typeof categories.$inferInsert> = {};
    if (body.name !== undefined) update.name = body.name;
    if (body.parentId !== undefined) update.parentId = body.parentId;
    if (body.sortOrder !== undefined) update.sortOrder = body.sortOrder;

    if (Object.keys(update).length === 0) {
      const [row] = await db.select().from(categories).where(eq(categories.id, req.params['id']!));
      if (!row) {
        res.status(404).json({ error: 'Category not found' });
        return;
      }
      res.json(toPublic(row));
      return;
    }

    const [category] = await db
      .update(categories)
      .set(update)
      .where(eq(categories.id, req.params['id']!))
      .returning();
    if (!category) {
      res.status(500).json({ error: 'Failed to update category' });
      return;
    }
    res.json(toPublic(category));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update category error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  // Ensure ownership via the parent tree
  const [target] = await db
    .select({ id: categories.id })
    .from(categories)
    .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
    .where(and(eq(categories.id, req.params['id']!), eq(categoryTrees.userId, userId)));
  if (!target) {
    res.status(404).json({ error: 'Category not found' });
    return;
  }
  await db.delete(categories).where(eq(categories.id, req.params['id']!));
  res.status(204).send();
});

function toPublic(c: Category) {
  return {
    id: c.id,
    treeId: c.treeId,
    parentId: c.parentId,
    name: c.name,
    sortOrder: c.sortOrder,
  };
}

export default router;
