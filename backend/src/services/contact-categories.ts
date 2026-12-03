/**
 * Contact-category propagation — keeps `category_assignments` in sync with
 * the `contacts.category_id` "default category for this counterparty"
 * rule. Two callers:
 *
 *   1. `routes/contacts.ts` on create/update — when the contact's
 *      categoryId changes, re-mirror across every existing transfer
 *      whose `from_address` or `to_address` matches the contact's
 *      primary or any additional address. Old assignment from the
 *      previous category gets removed; new assignment gets inserted
 *      (ON CONFLICT DO NOTHING so manual assignments stay).
 *
 *   2. `services/sync.ts` after the main flow — re-apply every contact's
 *      categoryId across the user's whole ledger. One INSERT…SELECT with
 *      ON CONFLICT DO NOTHING; idempotent and cheap when nothing matches.
 *
 * Why apply on the whole ledger and not just the freshly-inserted rows:
 * insertTransfer auto-assigns from history (last 5 categories on this
 * counterparty), which can miss when the user has just set a contact's
 * default. Running this sweep at end-of-sync means the user can rely on
 * "set category on contact → next sync paints the past too."
 */
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import {
  categoryAssignments,
  contactAddresses,
  contacts,
  transfers,
} from '../db/schema.js';

export interface ApplyContactCategoryResult {
  matched: number;
  inserted: number;
  removed: number;
}

/**
 * Re-mirror one contact's category onto matching transfers.
 *
 * @param previousCategoryId  the contact's category_id before the change
 *                            (null if none). Used to clear stale
 *                            assignments when the user switches the
 *                            default to a different category.
 */
export async function applyContactCategory(
  userId: string,
  contactId: string,
  newCategoryId: string | null,
  previousCategoryId: string | null,
): Promise<ApplyContactCategoryResult> {
  const db = getDb();

  // Address set = primary + extras. The schema enforces per-user
  // uniqueness across both, so no dedup needed.
  const [contact] = await db
    .select({ address: contacts.address })
    .from(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.userId, userId)));
  if (!contact) return { matched: 0, inserted: 0, removed: 0 };

  const extras = await db
    .select({ address: contactAddresses.address })
    .from(contactAddresses)
    .where(eq(contactAddresses.contactId, contactId));
  const addresses = [contact.address, ...extras.map((e) => e.address)];

  const matching = await db
    .select({ id: transfers.id })
    .from(transfers)
    .where(
      and(
        eq(transfers.userId, userId),
        or(
          inArray(transfers.fromAddress, addresses),
          inArray(transfers.toAddress, addresses),
        ),
      ),
    );
  if (matching.length === 0) {
    return { matched: 0, inserted: 0, removed: 0 };
  }

  const ids = matching.map((m) => m.id);
  const CHUNK = 5000;
  let removed = 0;
  let inserted = 0;

  // Strip stale assignments from the previous default — this is what
  // makes "switch the contact from cat A to cat B" actually move past
  // rows, not just additively pile B on top of A.
  if (previousCategoryId && previousCategoryId !== newCategoryId) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const deleted = await db
        .delete(categoryAssignments)
        .where(
          and(
            eq(categoryAssignments.categoryId, previousCategoryId),
            inArray(categoryAssignments.transferId, slice),
          ),
        )
        .returning({ id: categoryAssignments.id });
      removed += deleted.length;
    }
  }

  if (newCategoryId) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const rows = await db
        .insert(categoryAssignments)
        .values(slice.map((tid) => ({ transferId: tid, categoryId: newCategoryId })))
        .onConflictDoNothing({
          target: [categoryAssignments.transferId, categoryAssignments.categoryId],
        })
        .returning({ id: categoryAssignments.id });
      inserted += rows.length;
    }
  }

  return { matched: matching.length, inserted, removed };
}

/**
 * Re-apply every contact's categoryId across the user's full ledger.
 * Single INSERT…SELECT joining contacts → (primary | additional addresses)
 * → transfers, with ON CONFLICT DO NOTHING so manual assignments persist.
 * Does NOT remove stale assignments — that case is rare (user re-binds
 * an address from contact A to contact B mid-flight) and the explicit
 * `applyContactCategory` handles deliberate category swaps.
 */
export async function reapplyAllContactCategoriesForUser(userId: string): Promise<void> {
  const db = getDb();

  // Bail early if the user has zero contacts with a default category —
  // a SELECT is cheaper than the join below.
  const [counter] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contacts)
    .where(and(eq(contacts.userId, userId), isNotNull(contacts.categoryId)));
  if (!counter || counter.count === 0) return;

  await db.execute(sql`
    INSERT INTO category_assignments (transfer_id, category_id)
    SELECT DISTINCT t.id, c.category_id
    FROM contacts c
    LEFT JOIN contact_addresses ca ON ca.contact_id = c.id
    JOIN transfers t
      ON t.user_id = c.user_id
     AND (
       t.from_address = c.address
       OR t.to_address = c.address
       OR t.from_address = ca.address
       OR t.to_address = ca.address
     )
    WHERE c.user_id = ${userId}
      AND c.category_id IS NOT NULL
    ON CONFLICT (transfer_id, category_id) DO NOTHING
  `);
}
