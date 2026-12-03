import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { eq, and, asc, ilike, or, inArray, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import {
  contacts,
  contactAddresses,
  categories,
  categoryTrees,
  type Contact,
} from '../db/schema.js';
import { recomputeBlockedForUser } from '../services/blocklist.js';
import { applyContactCategory } from '../services/contact-categories.js';
import { isUuid } from '../lib/validation.js';

const router = Router();

// Reject a non-uuid :id before any handler runs (pg rejects bad uuids → would
// crash the async handler). The :address param is base58, validated per-route.
router.param('id', (_req, res, next, id) => {
  if (!isUuid(id)) {
    res.status(400).json({ error: 'Invalid id: expected a UUID' });
    return;
  }
  next();
});

const createContactSchema = z.object({
  address: z.string().min(32).max(64),
  label: z.string().min(1),
  note: z.string().optional(),
  internal: z.boolean().optional(),
  isMe: z.boolean().optional(), // legacy alias — frontend may deploy separately
  categoryId: z.string().uuid().nullable().optional(),
});

const updateContactSchema = z.object({
  label: z.string().min(1).optional(),
  note: z.string().optional(),
  internal: z.boolean().optional(),
  isMe: z.boolean().optional(), // legacy alias — frontend may deploy separately
  isSuspicious: z.boolean().optional(),
  isBlocked: z.boolean().optional(),
  /** Default category for this contact's transfers. `null` clears it.
   *  Omitting the key leaves the existing value alone. */
  categoryId: z.string().uuid().nullable().optional(),
});

/** Confirm the category belongs to the user (via its tree). Returns true
 *  for `null` (clearing the default is always permitted). */
async function isCategoryOwnedByUser(
  userId: string,
  categoryId: string | null | undefined,
): Promise<boolean> {
  if (categoryId == null) return true;
  const db = getDb();
  const [row] = await db
    .select({ id: categories.id })
    .from(categories)
    .innerJoin(categoryTrees, eq(categoryTrees.id, categories.treeId))
    .where(and(eq(categories.id, categoryId), eq(categoryTrees.userId, userId)));
  return !!row;
}

router.get('/', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const page = Math.max(1, parseInt(req.query['page'] as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query['limit'] as string) || 50));
  const offset = (page - 1) * limit;
  const db = getDb();

  const filters: (SQL | undefined)[] = [eq(contacts.userId, userId)];
  if (req.query['search']) {
    const term = `%${req.query['search']}%`;
    // Match against label, primary address, OR any of the contact's
    // additional addresses (subselect on the join table — the index on
    // `contact_addresses.address` keeps this cheap).
    // NOTE: when the user has label encryption on (users.labels_encrypted),
    // contacts.label holds `enc:v1:` ciphertext, so this ILIKE simply won't
    // match a plaintext term — the address branches still work, and the client
    // does label-text search over decrypted values. Nothing to gate: the query
    // degrades gracefully (no error, no leak), it just returns no label hits.
    filters.push(
      or(
        ilike(contacts.label, term),
        ilike(contacts.address, term),
        sql`EXISTS (
          SELECT 1 FROM ${contactAddresses}
          WHERE ${contactAddresses.contactId} = ${contacts.id}
          AND ${contactAddresses.address} ILIKE ${term}
        )`,
      ),
    );
  }
  const internalQ = req.query['internal'] ?? req.query['is_me'];
  if (internalQ === 'true') filters.push(eq(contacts.internal, true));
  else if (internalQ === 'false') filters.push(eq(contacts.internal, false));
  if (req.query['is_suspicious'] === 'true') filters.push(eq(contacts.isSuspicious, true));
  if (req.query['is_blocked'] === 'true') filters.push(eq(contacts.isBlocked, true));
  else if (req.query['is_blocked'] === 'false') filters.push(eq(contacts.isBlocked, false));

  const where = and(...filters);

  const [counter] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contacts)
    .where(where);
  const total = counter?.count ?? 0;

  const rows = await db
    .select()
    .from(contacts)
    .where(where)
    .orderBy(asc(contacts.label))
    .limit(limit)
    .offset(offset);

  // Pull additional-addresses for the loaded page in one batched query
  // and group by contactId. Avoids N+1.
  const ids = rows.map((r) => r.id);
  const extraByContact = new Map<string, string[]>();
  if (ids.length > 0) {
    const extras = await db
      .select({ contactId: contactAddresses.contactId, address: contactAddresses.address })
      .from(contactAddresses)
      .where(inArray(contactAddresses.contactId, ids))
      .orderBy(asc(contactAddresses.createdAt));
    for (const e of extras) {
      const arr = extraByContact.get(e.contactId) ?? [];
      arr.push(e.address);
      extraByContact.set(e.contactId, arr);
    }
  }

  res.json({
    data: rows.map((r) => toPublic(r, extraByContact.get(r.id) ?? [])),
    total,
    page,
    limit,
  });
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = createContactSchema.parse(req.body);
    const db = getDb();

    if (!(await isCategoryOwnedByUser(userId, body.categoryId))) {
      res.status(400).json({ error: 'Category not found' });
      return;
    }

    const [existing] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), eq(contacts.address, body.address)));
    if (existing) {
      res.status(409).json({ error: 'Contact with this address already exists' });
      return;
    }

    const [contact] = await db
      .insert(contacts)
      .values({
        userId,
        address: body.address,
        label: body.label,
        note: body.note ?? null,
        internal: body.internal ?? body.isMe ?? false,
        categoryId: body.categoryId ?? null,
      })
      .returning();
    if (!contact) {
      res.status(500).json({ error: 'Failed to create contact' });
      return;
    }
    if (contact.categoryId) {
      // Backfill past transfers to this counterparty.
      await applyContactCategory(userId, contact.id, contact.categoryId, null);
    }
    res.status(201).json(toPublic(contact, []));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Create contact error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = updateContactSchema.parse(req.body);
    const db = getDb();

    if (body.categoryId !== undefined && !(await isCategoryOwnedByUser(userId, body.categoryId))) {
      res.status(400).json({ error: 'Category not found' });
      return;
    }

    // Fetch the prior categoryId so we know what to clear when the user
    // switches from cat A to cat B (otherwise B piles on top of A).
    const [before] = await db
      .select({ categoryId: contacts.categoryId })
      .from(contacts)
      .where(and(eq(contacts.id, req.params['id']!), eq(contacts.userId, userId)));

    const update: Partial<typeof contacts.$inferInsert> = { updatedAt: new Date() };
    if (body.label !== undefined) update.label = body.label;
    if (body.note !== undefined) update.note = body.note;
    const internalVal = body.internal ?? body.isMe;
    if (internalVal !== undefined) update.internal = internalVal;
    if (body.isSuspicious !== undefined) update.isSuspicious = body.isSuspicious;
    if (body.isBlocked !== undefined) update.isBlocked = body.isBlocked;
    if (body.categoryId !== undefined) update.categoryId = body.categoryId;

    const [contact] = await db
      .update(contacts)
      .set(update)
      .where(and(eq(contacts.id, req.params['id']!), eq(contacts.userId, userId)))
      .returning();
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' });
      return;
    }
    if (body.isBlocked !== undefined) {
      // Block-state changed → propagate to existing transfers.
      await recomputeBlockedForUser(userId);
    }
    if (body.categoryId !== undefined) {
      // Re-mirror across past transfers. Removes stale assignments tied
      // to the previous default, inserts new ones for the current.
      await applyContactCategory(
        userId,
        contact.id,
        contact.categoryId,
        before?.categoryId ?? null,
      );
    }
    const extras = await db
      .select({ address: contactAddresses.address })
      .from(contactAddresses)
      .where(eq(contactAddresses.contactId, contact.id))
      .orderBy(asc(contactAddresses.createdAt));
    res.json(toPublic(contact, extras.map((e) => e.address)));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update contact error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [deleted] = await db
    .delete(contacts)
    .where(and(eq(contacts.id, req.params['id']!), eq(contacts.userId, userId)))
    .returning({ id: contacts.id });
  if (!deleted) {
    res.status(404).json({ error: 'Contact not found' });
    return;
  }
  res.status(204).send();
});

// ─── Additional addresses for a contact ────────────────────────────────────

const addAddressSchema = z.object({ address: z.string().min(32).max(64) });

router.post('/:id/addresses', async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const body = addAddressSchema.parse(req.body);
    const db = getDb();

    const [contact] = await db
      .select({ id: contacts.id, address: contacts.address })
      .from(contacts)
      .where(and(eq(contacts.id, req.params['id']!), eq(contacts.userId, userId)));
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' });
      return;
    }
    if (contact.address === body.address) {
      res.status(409).json({ error: 'Address is already the contact primary' });
      return;
    }
    // Reject if the address is bound to any other contact of this user
    // (primary OR additional) — keeps per-user uniqueness.
    const [collisionPrimary] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), eq(contacts.address, body.address)));
    if (collisionPrimary) {
      res.status(409).json({ error: 'Address belongs to another contact (primary)' });
      return;
    }
    const collisionExtra = await db
      .select({ id: contactAddresses.id })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), eq(contactAddresses.address, body.address)));
    if (collisionExtra.length > 0) {
      res.status(409).json({ error: 'Address belongs to another contact' });
      return;
    }

    await db
      .insert(contactAddresses)
      .values({ contactId: contact.id, address: body.address })
      .onConflictDoNothing();

    // If this contact already has a default category, propagate to past
    // transfers that involve the freshly-added address.
    const [contactFull] = await db
      .select({ categoryId: contacts.categoryId })
      .from(contacts)
      .where(eq(contacts.id, contact.id));
    if (contactFull?.categoryId) {
      await applyContactCategory(userId, contact.id, contactFull.categoryId, null);
    }

    res.status(201).json({ contactId: contact.id, address: body.address });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Add contact address error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id/addresses/:address', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();

  const [contact] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.id, req.params['id']!), eq(contacts.userId, userId)));
  if (!contact) {
    res.status(404).json({ error: 'Contact not found' });
    return;
  }
  const [deleted] = await db
    .delete(contactAddresses)
    .where(
      and(
        eq(contactAddresses.contactId, contact.id),
        eq(contactAddresses.address, req.params['address']!),
      ),
    )
    .returning({ id: contactAddresses.id });
  if (!deleted) {
    res.status(404).json({ error: 'Address not found' });
    return;
  }
  res.status(204).send();
});

function toPublic(c: Contact, additionalAddresses: string[]) {
  return {
    id: c.id,
    address: c.address,
    additionalAddresses,
    label: c.label,
    note: c.note,
    internal: c.internal,
    isMe: c.internal, // legacy output alias — lets a not-yet-updated frontend keep rendering
    isSuspicious: c.isSuspicious,
    isBlocked: c.isBlocked,
    categoryId: c.categoryId,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export default router;
