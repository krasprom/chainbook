/**
 * Known-addresses registry. Seeded from src/lib/known-addresses-seed.ts on
 * server startup (idempotent — ON CONFLICT DO NOTHING). Used by the
 * transfers route as a fallback when the user has no contact label for a
 * counterparty.
 */
import { eq, inArray } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { knownAddresses } from '../db/schema.js';
import { KNOWN_ADDRESSES_SEED } from '../lib/known-addresses-seed.js';

let seeded = false;

export async function seedKnownAddresses(): Promise<void> {
  if (seeded) return;
  seeded = true;
  if (KNOWN_ADDRESSES_SEED.length === 0) return;
  const db = getDb();
  await db
    .insert(knownAddresses)
    .values(
      KNOWN_ADDRESSES_SEED.map((s) => ({
        address: s.address,
        blockchain: 'solana' as const,
        name: s.name,
        category: s.category,
      })),
    )
    .onConflictDoNothing({ target: [knownAddresses.address, knownAddresses.blockchain] });
}

/**
 * Resolve labels for a list of addresses against the system table. Returns
 * a map: address → { name, category }. Missing addresses are absent from
 * the map.
 */
export async function lookupKnownAddresses(
  addresses: string[],
): Promise<Map<string, { name: string; category: string }>> {
  const result = new Map<string, { name: string; category: string }>();
  if (addresses.length === 0) return result;
  const db = getDb();
  const rows = await db
    .select({
      address: knownAddresses.address,
      name: knownAddresses.name,
      category: knownAddresses.category,
    })
    .from(knownAddresses)
    .where(inArray(knownAddresses.address, addresses));
  for (const r of rows) result.set(r.address, { name: r.name, category: r.category });
  // The query selected by primary key on address only, blockchain implicit.
  // If we ever support multiple chains, narrow with eq(... blockchain).
  void eq;
  return result;
}
