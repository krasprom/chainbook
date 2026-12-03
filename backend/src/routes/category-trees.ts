/**
 * Category trees endpoints (SPEC §4.5).
 *
 *   GET    /api/category-trees       → trees with nested categories
 *   POST   /api/category-trees       → create tree
 *   PUT    /api/category-trees/:id   → rename tree
 *   DELETE /api/category-trees/:id   → delete tree (cascades to categories + assignments)
 *
 * Per-category CRUD lives in routes/categories.ts.
 */
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and, asc } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { categoryTrees, categories, type Category } from '../db/schema.js';

const router = Router();

const createTreeSchema = z.object({
  name: z.string().min(1),
  treeType: z.enum(['balance_sheet', 'custom']).default('custom'),
});

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const trees = await db
    .select()
    .from(categoryTrees)
    .where(eq(categoryTrees.userId, userId))
    .orderBy(asc(categoryTrees.createdAt));
  const cats = await db
    .select({
      id: categories.id,
      treeId: categories.treeId,
      parentId: categories.parentId,
      name: categories.name,
      sortOrder: categories.sortOrder,
    })
    .from(categories)
    .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
    .where(eq(categoryTrees.userId, userId))
    .orderBy(asc(categories.sortOrder), asc(categories.name));
  res.json(
    trees.map((tree) => ({
      id: tree.id,
      name: tree.name,
      treeType: tree.treeType,
      categories: buildCategoryTree(cats.filter((c) => c.treeId === tree.id)),
    })),
  );
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = createTreeSchema.parse(req.body);
    const db = getDb();
    const [tree] = await db
      .insert(categoryTrees)
      .values({ userId, name: body.name, treeType: body.treeType })
      .returning();
    if (!tree) {
      res.status(500).json({ error: 'Failed to create category tree' });
      return;
    }
    res.status(201).json({
      id: tree.id,
      name: tree.name,
      treeType: tree.treeType,
      categories: [],
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Create tree error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const { name } = z.object({ name: z.string().min(1) }).parse(req.body);
    const db = getDb();
    const [tree] = await db
      .update(categoryTrees)
      .set({ name })
      .where(and(eq(categoryTrees.id, req.params['id']!), eq(categoryTrees.userId, userId)))
      .returning();
    if (!tree) {
      res.status(404).json({ error: 'Category tree not found' });
      return;
    }
    res.json({ id: tree.id, name: tree.name, treeType: tree.treeType });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update tree error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [deleted] = await db
    .delete(categoryTrees)
    .where(and(eq(categoryTrees.id, req.params['id']!), eq(categoryTrees.userId, userId)))
    .returning({ id: categoryTrees.id });
  if (!deleted) {
    res.status(404).json({ error: 'Category tree not found' });
    return;
  }
  res.status(204).send();
});

interface CategoryNode {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  children: CategoryNode[];
}

type CategoryFlat = Pick<Category, 'id' | 'parentId' | 'name' | 'sortOrder' | 'treeId'>;

function buildCategoryTree(cats: CategoryFlat[]): CategoryNode[] {
  const nodes = new Map<string, CategoryNode>();
  for (const c of cats) {
    nodes.set(c.id, {
      id: c.id,
      name: c.name,
      parentId: c.parentId,
      sortOrder: c.sortOrder,
      children: [],
    });
  }
  const roots: CategoryNode[] = [];
  for (const node of nodes.values()) {
    if (node.parentId && nodes.has(node.parentId)) {
      nodes.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export default router;
