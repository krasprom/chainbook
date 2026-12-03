import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { userEntitlements } from '../db/schema.js';

export const FEATURES = ['validators'] as const;
export type Feature = (typeof FEATURES)[number];

function activeClause(now: Date) {
  return or(isNull(userEntitlements.expiresAt), gt(userEntitlements.expiresAt, now));
}

export async function hasEntitlement(userId: string, feature: Feature, now: Date = new Date()): Promise<boolean> {
  const [row] = await getDb()
    .select({ feature: userEntitlements.feature })
    .from(userEntitlements)
    .where(and(eq(userEntitlements.userId, userId), eq(userEntitlements.feature, feature), activeClause(now)));
  return Boolean(row);
}

export async function listActiveEntitlements(userId: string, now: Date = new Date()): Promise<Feature[]> {
  const rows = await getDb()
    .select({ feature: userEntitlements.feature })
    .from(userEntitlements)
    .where(and(eq(userEntitlements.userId, userId), activeClause(now)));
  return rows.map((r) => r.feature).filter((f): f is Feature => (FEATURES as readonly string[]).includes(f));
}

export async function grantEntitlement(
  userId: string,
  feature: Feature,
  opts: { source: 'admin' | 'billing'; expiresAt?: Date | null },
): Promise<void> {
  const values = { userId, feature, source: opts.source, expiresAt: opts.expiresAt ?? null, grantedAt: new Date() };
  await getDb()
    .insert(userEntitlements)
    .values(values)
    .onConflictDoUpdate({
      target: [userEntitlements.userId, userEntitlements.feature],
      set: { source: values.source, expiresAt: values.expiresAt, grantedAt: values.grantedAt },
    });
}

export async function revokeEntitlement(userId: string, feature: Feature): Promise<void> {
  await getDb()
    .delete(userEntitlements)
    .where(and(eq(userEntitlements.userId, userId), eq(userEntitlements.feature, feature)));
}
