import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { userEntitlements, validators, wallets } from '../../db/schema.js';
import { enqueueSync } from '../../services/sync-queue.js';
import { FEATURE } from './constants.js';

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_MS = 60_000;

/** Enqueue every entitled validator; the sync itself is a cheap no-op when no epoch closed. */
export async function enqueueEntitledValidators(): Promise<number> {
  const now = new Date();
  const rows = await getDb()
    .select({ userId: validators.userId, walletId: wallets.id })
    .from(validators)
    .innerJoin(wallets, and(eq(wallets.validatorId, validators.id), eq(wallets.kind, 'validator_vote')))
    .innerJoin(userEntitlements, and(eq(userEntitlements.userId, validators.userId), eq(userEntitlements.feature, FEATURE)))
    .where(or(isNull(userEntitlements.expiresAt), gt(userEntitlements.expiresAt, now)));
  for (const r of rows) enqueueSync({ userId: r.userId, walletId: r.walletId });
  return rows.length;
}

// RPC-exact block rewards exist only for the previous epoch; deploys restart often, so also run shortly after boot.
export function startValidatorEpochTimer(run: () => Promise<unknown> = enqueueEntitledValidators): NodeJS.Timeout {
  const tick = () => { run().catch((err) => console.error('[validators] timer failed:', err)); };
  setTimeout(tick, FIRST_RUN_MS).unref();
  const t = setInterval(tick, CHECK_EVERY_MS);
  t.unref();
  return t;
}
