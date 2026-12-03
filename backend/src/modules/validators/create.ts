import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { syncStatus, validators, wallets, type Wallet } from '../../db/schema.js';
import { enqueueSync } from '../../services/sync-queue.js';
import type { ValidatorImportHook } from '../../services/module-registry.js';

function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

export function publicWallet(w: Wallet) {
  return {
    id: w.id, address: w.address, label: w.label, color: w.color, blockchain: w.blockchain, internal: w.internal,
    lastSyncedAt: w.lastSyncedAt, createdAt: w.createdAt, kind: w.kind, validatorId: w.validatorId,
  };
}

export const createValidator: ValidatorImportHook = async ({ userId, label, color, validator }) => {
  const db = getDb();
  const clash = await db
    .select({ id: wallets.id, address: wallets.address })
    .from(wallets)
    .where(and(eq(wallets.userId, userId), inArray(wallets.address, [validator.vote, validator.identity])));
  if (clash.length > 0) return { status: 409, body: { error: 'wallet_exists', wallets: clash } };

  let created;
  try {
    created = await db.transaction(async (tx) => {
      const [v] = await tx.insert(validators).values({ userId, voteAddress: validator.vote, identityAddress: validator.identity, label, color }).returning();
      if (!v) throw new Error('validator insert returned nothing');
      const ws = await tx.insert(wallets).values([
        { userId, address: validator.vote, label, color, kind: 'validator_vote', validatorId: v.id },
        { userId, address: validator.identity, label, color, kind: 'validator_identity', validatorId: v.id },
      ]).returning();
      await tx.insert(syncStatus).values(ws.map((w) => ({ userId, walletId: w.id, status: 'syncing' })));
      return { v, ws };
    });
  } catch (err) {
    // A concurrent import of the same pair slips past the clash check; the unique keys catch it.
    if (isUniqueViolation(err)) return { status: 409, body: { error: 'wallet_exists' } };
    throw err;
  }
  // One sync covers both wallets: the handler syncs the whole validator bundle.
  const voteWallet = created.ws.find((w) => w.kind === 'validator_vote');
  if (voteWallet) enqueueSync({ userId, walletId: voteWallet.id });
  return { status: 201, body: { validator: created.v, wallets: created.ws.map(publicWallet) } };
};
