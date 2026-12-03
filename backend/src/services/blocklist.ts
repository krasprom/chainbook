/**
 * Hard block-list of counterparty addresses.
 *
 * Anti-spoof / dust-spray detection (services/spam-detector.ts) is heuristic
 * and can mis-fire on real transactions. The block-list is a deliberate user
 * choice: "I never want to see anything from this address again". A blocked
 * counterparty is hidden from the default Transfers feed but reachable via
 * the "Show blocked" toggle.
 *
 * Storage: contacts.is_blocked = true.
 *   • Adding to the block-list also creates the contact (with a placeholder
 *     label) so the user can see and manage the entry from the Address Book.
 *   • Removing from the block-list keeps the contact (with empty label) so
 *     the user can edit it normally.
 *
 * Effect on transfers: transfers.is_blocked is recomputed for every row whose
 * counterparty matches one of the user's blocked addresses. Recomputed at
 * sync-time AND immediately when the user toggles a block via the API.
 */
import { eq, and, or, inArray, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { contacts, contactAddresses, transfers, wallets } from '../db/schema.js';

/** Return the addresses the user has blocked. The block flag lives on the
 *  contact, but it logically applies to every address bound to the
 *  contact — primary AND additional. */
export async function loadBlockedAddresses(userId: string): Promise<Set<string>> {
  const db = getDb();
  const [primary, extra] = await Promise.all([
    db.select({ address: contacts.address })
      .from(contacts)
      .where(and(eq(contacts.userId, userId), eq(contacts.isBlocked, true))),
    db.select({ address: contactAddresses.address })
      .from(contactAddresses)
      .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
      .where(and(eq(contacts.userId, userId), eq(contacts.isBlocked, true))),
  ]);
  const out = new Set<string>();
  for (const r of primary) out.add(r.address);
  for (const r of extra) out.add(r.address);
  return out;
}

/**
 * Mark / unmark transfers as blocked based on the current block-list.
 * For each user wallet, every row whose counterparty (the *other* side
 * relative to the wallet's direction) sits in the blocked set is flipped
 * to is_blocked=true; everything else flips back to false.
 */
export async function recomputeBlockedForUser(userId: string): Promise<void> {
  const db = getDb();
  const blocked = await loadBlockedAddresses(userId);

  // Two-pass UPDATE using inArray (which drizzle parameterises as the
  // standard `IN ($1, $2, …)` form). The earlier `= ANY($1::text[])`
  // form did not bind a JS array as a Postgres array — it silently
  // matched nothing on non-empty input and threw a syntax error on
  // empty input (`ANY(()::text[])`). Same pitfall documented in
  // docs/context.md.

  // Pass 1: clear stale flags.
  await db
    .update(transfers)
    .set({ isBlocked: false })
    .where(and(eq(transfers.userId, userId), eq(transfers.isBlocked, true)));

  if (blocked.size === 0) return;

  // Pass 2: re-flag matches.
  const blockedArr = [...blocked];
  await db
    .update(transfers)
    .set({ isBlocked: true })
    .where(
      and(
        eq(transfers.userId, userId),
        or(
          and(eq(transfers.direction, 'in'), inArray(transfers.fromAddress, blockedArr)),
          and(eq(transfers.direction, 'out'), inArray(transfers.toAddress, blockedArr)),
        ),
      ),
    );
}

/**
 * Add an address to the block-list. Creates a minimal contact if none
 * exists, otherwise just flips the flag. Idempotent.
 */
export async function blockAddress(
  userId: string,
  address: string,
  label?: string,
): Promise<void> {
  const db = getDb();
  // Reject blocking your own wallets to avoid self-DoS.
  const [own] = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(and(eq(wallets.userId, userId), eq(wallets.address, address)));
  if (own) throw new Error('Cannot block one of your own wallets');

  await db
    .insert(contacts)
    .values({
      userId,
      address,
      label: label?.trim() || 'Blocked',
      isBlocked: true,
    })
    .onConflictDoUpdate({
      target: [contacts.userId, contacts.address],
      set: { isBlocked: true, updatedAt: sql`NOW()` },
    });

  await recomputeBlockedForUser(userId);
}

/** Remove an address from the block-list. The contact stays. */
export async function unblockAddress(userId: string, address: string): Promise<void> {
  const db = getDb();
  await db
    .update(contacts)
    .set({ isBlocked: false, updatedAt: sql`NOW()` })
    .where(and(eq(contacts.userId, userId), eq(contacts.address, address)));

  await recomputeBlockedForUser(userId);
}
