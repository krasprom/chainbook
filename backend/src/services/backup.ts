/**
 * Backup service — collects the user's curated settings into a single
 * versioned JSON document, and restores from one.
 *
 * Settings-only: wallets (incl. validator pairs), contacts, rules, category trees, categories.
 * Transfers (and any category assignments / notes attached to them) are
 * NOT exported — they're derived from on-chain history and rebuildable
 * via Sync. Keeping them out of the backup keeps the file tiny (KB instead
 * of MB), makes import fast, and avoids portability headaches when sync
 * state drifts. After restoring, run Sync on each wallet to repopulate
 * transfers.
 *
 * Replace-semantics: import wipes the user's settings (wallets, contacts,
 * rules, category trees, categories) and inserts the snapshot. Wiping
 * wallets cascade-deletes their transfers — that's intentional (the
 * backup is the new source of truth and doesn't carry transfers).
 * Identity rows (users / auth_identities) are NOT touched — the file is
 * bound to whichever account is logged in.
 *
 * Backward compat: older v1 files contain `transfers` and
 * `categoryAssignments` arrays. We accept and ignore them — the zod
 * schema marks them optional so old files validate.
 *
 * Original UUIDs from the file are not preserved on restore. We regenerate
 * IDs and keep an old → new map to translate FKs (parent_id / tree_id).
 */
import { randomUUID } from 'crypto';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/db.js';
import {
  wallets,
  validators,
  contacts,
  rules,
  categoryTrees,
  categories,
  users,
  userLabelEncryption,
} from '../db/schema.js';
import { getLabelEncryption } from './label-encryption.js';
import { userHasModule } from './module-registry.js';
import { checkWalletEligibility } from './wallet-import-guard.js';

export const BACKUP_VERSION = 4 as const;
export const BACKUP_FORMAT = 'chainbook-backup' as const;

// ─── Zod schema ────────────────────────────────────────────────────────────

const walletSchema = z.object({
  id: z.string(),
  address: z.string(),
  label: z.string(),
  color: z.string(),
  blockchain: z.string(),
  internal: z.boolean().optional(),
  lastSyncedAt: z.string().nullable(),
  createdAt: z.string(),
  kind: z.enum(['wallet', 'validator_vote', 'validator_identity']).optional(),
  validatorId: z.string().nullable().optional(),
});

// v4 — validator vote/identity pairs; per-epoch state is rebuilt by the next sync, not restored.
const validatorSchema = z.object({
  id: z.string(),
  voteAddress: z.string(),
  identityAddress: z.string(),
  label: z.string(),
  color: z.string(),
  createdAt: z.string(),
});

const contactSchema = z.object({
  id: z.string(),
  address: z.string(),
  label: z.string(),
  note: z.string().nullable(),
  internal: z.boolean().optional(),
  isMe: z.boolean().optional(),
  isSuspicious: z.boolean(),
  isBlocked: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ruleSchema = z.object({
  id: z.string(),
  ruleType: z.string(),
  config: z.record(z.unknown()),
  enabled: z.boolean(),
  createdAt: z.string(),
});

const categorySchema = z.object({
  id: z.string(),
  treeId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  sortOrder: z.number(),
  createdAt: z.string(),
});

const categoryTreeSchema = z.object({
  id: z.string(),
  name: z.string(),
  treeType: z.string(),
  createdAt: z.string(),
});

// v3 — opt-in client-side label encryption. Carries the wrapped DEK + KDF
// material so a restore onto a fresh account keeps the ability to decrypt the
// (ciphertext) labels. The server is blind: these are all opaque strings.
// Optional so v1/v2 files (and v3 files of non-encrypting users) validate.
const labelEncryptionSchema = z
  .object({
    enabled: z.boolean(),
    wrappedPass: z.string(),
    wrappedRecovery: z.string(),
    saltPass: z.string(),
    saltRecovery: z.string(),
    kdfParams: z.object({
      algo: z.literal('argon2id'),
      m: z.number(),
      t: z.number(),
      p: z.number(),
    }),
    verifier: z.string(),
  })
  .optional();

// Legacy v1 files include `transfers` and `categoryAssignments`. We still
// accept them in the schema (so old files import without errors) but ignore
// the values — settings-only is the new contract.
export const backupV1Schema = z.object({
  format: z.literal(BACKUP_FORMAT),
  // Accept legacy v1, v2 (adds wallet/contact `internal` flag), and v3 (adds
  // the optional `labelEncryption` block). Field-level optionality covers the
  // shape differences so older files still validate. v4 adds validators.
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  exportedAt: z.string(),
  user: z.object({
    email: z.string(),
    name: z.string(),
  }),
  // Hard caps on every array: a malformed/hostile import can't make us
  // allocate or DELETE+bulk-INSERT an unbounded payload (the gzip cap bounds
  // bytes; these bound element counts). Limits are ~100× any realistic user.
  wallets: z.array(walletSchema).max(1000),
  validators: z.array(validatorSchema).max(1000).optional(),
  contacts: z.array(contactSchema).max(50000),
  rules: z.array(ruleSchema).max(1000),
  categoryTrees: z.array(categoryTreeSchema).max(1000),
  categories: z.array(categorySchema).max(20000),
  transfers: z.array(z.unknown()).max(2000000).optional(),
  categoryAssignments: z.array(z.unknown()).max(2000000).optional(),
  labelEncryption: labelEncryptionSchema,
});

export type BackupV1 = z.infer<typeof backupV1Schema>;

// ─── Collect (export) ──────────────────────────────────────────────────────

/**
 * Read the current state of `userId` into a `BackupV1` object. All numeric/
 * timestamp values are normalised to strings so JSON.stringify round-trips
 * losslessly.
 */
export async function collectBackup(userId: string): Promise<BackupV1> {
  const db = getDb();

  const [user] = await db
    .select({ email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error('User not found');

  const [walletRows, validatorRows, contactRows, ruleRows, treeRows] = await Promise.all([
    db.select().from(wallets).where(eq(wallets.userId, userId)),
    db.select().from(validators).where(eq(validators.userId, userId)),
    db.select().from(contacts).where(eq(contacts.userId, userId)),
    db.select().from(rules).where(eq(rules.userId, userId)),
    db.select().from(categoryTrees).where(eq(categoryTrees.userId, userId)),
  ]);

  // Categories don't carry user_id directly; join via tree.
  const treeIds = treeRows.map((t) => t.id);
  const categoryRows =
    treeIds.length > 0
      ? await db.select().from(categories).where(inArray(categories.treeId, treeIds))
      : [];

  // Label-encryption keys — only when the user has it enabled. Omitting the
  // field for non-encrypting users keeps a v3 export byte-identical to v2 + the
  // version bump (no empty object leaking into the file).
  const le = await getLabelEncryption(userId);
  const labelEncryption: BackupV1['labelEncryption'] = le.enabled
    ? {
        enabled: true,
        wrappedPass: le.wrappedPass!,
        wrappedRecovery: le.wrappedRecovery!,
        saltPass: le.saltPass!,
        saltRecovery: le.saltRecovery!,
        kdfParams: le.kdfParams as { algo: 'argon2id'; m: number; t: number; p: number },
        verifier: le.verifier!,
      }
    : undefined;

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    user: { email: user.email, name: user.name },
    wallets: walletRows.map((w) => ({
      id: w.id,
      address: w.address,
      label: w.label,
      color: w.color,
      blockchain: w.blockchain,
      internal: w.internal,
      lastSyncedAt: w.lastSyncedAt ? w.lastSyncedAt.toISOString() : null,
      createdAt: w.createdAt.toISOString(),
      kind: w.kind as 'wallet' | 'validator_vote' | 'validator_identity',
      validatorId: w.validatorId,
    })),
    validators: validatorRows.map((v) => ({
      id: v.id, voteAddress: v.voteAddress, identityAddress: v.identityAddress, label: v.label, color: v.color,
      createdAt: v.createdAt.toISOString(),
    })),
    contacts: contactRows.map((c) => ({
      id: c.id,
      address: c.address,
      label: c.label,
      note: c.note,
      internal: c.internal,
      isSuspicious: c.isSuspicious,
      isBlocked: c.isBlocked,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    })),
    rules: ruleRows.map((r) => ({
      id: r.id,
      ruleType: r.ruleType,
      config: (r.config as Record<string, unknown>) ?? {},
      enabled: r.enabled,
      createdAt: r.createdAt.toISOString(),
    })),
    categoryTrees: treeRows.map((t) => ({
      id: t.id,
      name: t.name,
      treeType: t.treeType,
      createdAt: t.createdAt.toISOString(),
    })),
    categories: categoryRows.map((c) => ({
      id: c.id,
      treeId: c.treeId,
      parentId: c.parentId,
      name: c.name,
      sortOrder: c.sortOrder,
      createdAt: c.createdAt.toISOString(),
    })),
    labelEncryption,
  };
}

// ─── Restore (import) ──────────────────────────────────────────────────────

export interface RestoreSummary {
  wallets: number;
  validators: number;
  /** Validator pairs in the file that were not restored: no entitlement, or the registry does not confirm the pair. */
  validatorsSkipped: number;
  /** Plain wallets in the file the import guard rejected (validator account or high-frequency wallet). */
  walletsSkipped: number;
  contacts: number;
  rules: number;
  categoryTrees: number;
  categories: number;
}

/** The import guard could not be consulted; nothing was restored. The route maps this to 503. */
export class EligibilityCheckUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`wallet eligibility check unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'EligibilityCheckUnavailableError';
  }
}

/** The file holds more wallets than one account may have; nothing was restored. The route maps this to 422. */
export class RestoreLimitError extends Error {
  constructor(public readonly limit: number) {
    super(`backup holds more than ${limit} wallets`);
    this.name = 'RestoreLimitError';
  }
}

/**
 * Wipe `userId`'s settings and insert everything from `payload`. Runs in a
 * single transaction so a partial failure can't leave the account in a
 * half-imported state. Returns counts of inserted rows.
 *
 * Note: wiping wallets cascade-deletes their transfers (and any category
 * assignments attached to those transfers). That's intentional — settings
 * are the new source of truth, transfers are rebuilt via Sync afterwards.
 */
export async function restoreBackup(
  userId: string,
  payload: BackupV1,
): Promise<RestoreSummary> {
  const db = getDb();

  // Build old → new ID maps for every entity that has FK-incoming edges.
  const treeIdMap = new Map(payload.categoryTrees.map((t) => [t.id, randomUUID()]));
  const categoryIdMap = new Map(payload.categories.map((c) => [c.id, randomUUID()]));

  const summary: RestoreSummary = {
    wallets: 0,
    validators: 0,
    validatorsSkipped: 0,
    walletsSkipped: 0,
    contacts: 0,
    rules: 0,
    categoryTrees: 0,
    categories: 0,
  };

  // Resolved before the transaction: the guard makes RPC calls and must not hold the wipe open.
  const plan = await restorableWallets(userId, completeValidatorPairs(payload));
  summary.validatorsSkipped = plan.validatorsSkipped;
  summary.walletsSkipped = plan.walletsSkipped;

  await db.transaction(async (tx) => {
    // Wipe — wallets cascade to transfers + category_assignments, trees
    // cascade to categories. Explicit order keeps logs readable.
    await tx.delete(validators).where(eq(validators.userId, userId));
    await tx.delete(wallets).where(eq(wallets.userId, userId));
    await tx.delete(contacts).where(eq(contacts.userId, userId));
    await tx.delete(rules).where(eq(rules.userId, userId));
    await tx.delete(categoryTrees).where(eq(categoryTrees.userId, userId));

    const validatorIdMap = new Map(plan.validators.map((v) => [v.id, randomUUID()]));
    if (plan.validators.length > 0) {
      await tx.insert(validators).values(
        plan.validators.map((v) => ({
          id: validatorIdMap.get(v.id)!, userId, voteAddress: v.voteAddress, identityAddress: v.identityAddress,
          label: v.label, color: v.color, createdAt: new Date(v.createdAt),
        })),
      );
      summary.validators = plan.validators.length;
    }

    if (plan.wallets.length > 0) {
      await tx.insert(wallets).values(
        plan.wallets.map((w) => {
          const validatorId = isValidatorKind(w.kind) ? validatorIdMap.get(w.validatorId!)! : null;
          return {
            id: randomUUID(),
            userId,
            address: w.address,
            label: w.label,
            color: w.color,
            blockchain: w.blockchain,
            internal: w.internal ?? true,
            // Force re-sync after restore — last_synced_at from the old
            // snapshot is meaningless on a freshly-cascaded transfers table.
            lastSyncedAt: null,
            createdAt: new Date(w.createdAt),
            kind: validatorId ? w.kind! : 'wallet',
            validatorId,
          };
        }),
      );
      summary.wallets = plan.wallets.length;
    }

    if (payload.contacts.length > 0) {
      await tx.insert(contacts).values(
        payload.contacts.map((c) => ({
          id: randomUUID(),
          userId,
          address: c.address,
          label: c.label,
          note: c.note,
          internal: c.internal ?? c.isMe ?? false,
          isSuspicious: c.isSuspicious,
          isBlocked: c.isBlocked,
          createdAt: new Date(c.createdAt),
          updatedAt: new Date(c.updatedAt),
        })),
      );
      summary.contacts = payload.contacts.length;
    }

    if (payload.rules.length > 0) {
      await tx.insert(rules).values(
        payload.rules.map((r) => ({
          id: randomUUID(),
          userId,
          ruleType: r.ruleType,
          config: r.config,
          enabled: r.enabled,
          createdAt: new Date(r.createdAt),
        })),
      );
      summary.rules = payload.rules.length;
    }

    // Category trees — must come before categories (FK).
    if (payload.categoryTrees.length > 0) {
      await tx.insert(categoryTrees).values(
        payload.categoryTrees.map((t) => ({
          id: treeIdMap.get(t.id)!,
          userId,
          name: t.name,
          treeType: t.treeType,
          createdAt: new Date(t.createdAt),
        })),
      );
      summary.categoryTrees = payload.categoryTrees.length;
    }

    // Categories — self-referencing parentId. Insert in topo-order
    // (parents first) so the FK reference always resolves.
    if (payload.categories.length > 0) {
      const sorted = topoSortCategories(payload.categories);
      await tx.insert(categories).values(
        sorted.map((c) => ({
          id: categoryIdMap.get(c.id)!,
          treeId: treeIdMap.get(c.treeId)!,
          parentId: c.parentId ? categoryIdMap.get(c.parentId)! : null,
          name: c.name,
          sortOrder: c.sortOrder,
          createdAt: new Date(c.createdAt),
        })),
      );
      summary.categories = payload.categories.length;
    }

    // Label-encryption keys (v3) — re-insert the wrapped DEK + KDF material and
    // flip the user's flag so a restore onto a fresh account keeps the ability
    // to decrypt the (ciphertext) labels we just restored above. Delete-first
    // mirrors the replace-semantics of the rest of the restore (the row is
    // PK'd on user_id, so a stale prior row would otherwise block the insert).
    const le = payload.labelEncryption;
    await tx.delete(userLabelEncryption).where(eq(userLabelEncryption.userId, userId));
    if (le?.enabled) {
      await tx.insert(userLabelEncryption).values({
        userId,
        dekWrappedPass: le.wrappedPass,
        dekWrappedRecovery: le.wrappedRecovery,
        kdfSaltPass: le.saltPass,
        kdfSaltRecovery: le.saltRecovery,
        kdfParams: le.kdfParams,
        verifier: le.verifier,
      });
      await tx.update(users).set({ labelsEncrypted: true }).where(eq(users.id, userId));
    } else {
      // v1/v2 file, or v3 of a non-encrypting user — ensure the target account
      // isn't left flagged as encrypted from a prior state.
      await tx.update(users).set({ labelsEncrypted: false }).where(eq(users.id, userId));
    }
  });

  return summary;
}

type BackupWallet = BackupV1['wallets'][number];
type BackupValidator = NonNullable<BackupV1['validators']>[number];

function isValidatorKind(kind: BackupWallet['kind']): boolean {
  return kind === 'validator_vote' || kind === 'validator_identity';
}

/**
 * Keep only complete validator pairs (exactly one vote + one identity wallet whose addresses match). Orphaned or
 * mismatched validator-kind wallets are dropped, never restored as plain wallets: a vote account in ordinary
 * signature sync would bypass the import guard.
 */
function completeValidatorPairs(payload: BackupV1): { validators: BackupValidator[]; wallets: BackupWallet[] } {
  const byId = new Map((payload.validators ?? []).map((v) => [v.id, v]));
  const matches = (w: BackupWallet): boolean => {
    const v = w.validatorId ? byId.get(w.validatorId) : undefined;
    if (!v) return false;
    return w.kind === 'validator_vote' ? w.address === v.voteAddress : w.address === v.identityAddress;
  };
  const counts = new Map<string, { vote: number; identity: number }>();
  for (const w of payload.wallets) {
    if (!isValidatorKind(w.kind) || !matches(w)) continue;
    const c = counts.get(w.validatorId!) ?? { vote: 0, identity: 0 };
    if (w.kind === 'validator_vote') c.vote += 1;
    else c.identity += 1;
    counts.set(w.validatorId!, c);
  }
  const complete = new Set([...counts].filter(([, c]) => c.vote === 1 && c.identity === 1).map(([id]) => id));
  return {
    validators: [...byId.values()].filter((v) => complete.has(v.id)),
    wallets: payload.wallets.filter((w) => !isValidatorKind(w.kind) || (matches(w) && complete.has(w.validatorId!))),
  };
}

/**
 * Order categories so every parent comes before its children. The
 * `categories.parent_id` FK has `ON DELETE CASCADE` but no deferral, so the
 * INSERT must respect topological order at row time. Cycles are not
 * possible by schema (categories form a tree per category_tree); if one
 * sneaks in we fall back to source order so the insert still attempts and
 * Postgres surfaces a clear FK violation.
 */
function topoSortCategories<T extends { id: string; parentId: string | null }>(
  list: T[],
): T[] {
  const byId = new Map(list.map((c) => [c.id, c]));
  const out: T[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  function visit(c: T): void {
    if (visited.has(c.id)) return;
    if (visiting.has(c.id)) return;
    visiting.add(c.id);
    if (c.parentId && byId.has(c.parentId)) visit(byId.get(c.parentId)!);
    visiting.delete(c.id);
    visited.add(c.id);
    out.push(c);
  }

  for (const c of list) visit(c);
  return out.length === list.length ? out : list;
}

/**
 * A backup file is user-supplied, so restoring a wallet is the same act as importing one through POST /api/wallets
 * and runs the same gates: the per-user wallet cap first (it also bounds the RPC calls below), then the import
 * guard on every address. A validator pair restores only when the module is on, the user holds the entitlement and
 * the registry confirms `identityAddress` is the identity of `voteAddress`; a plain wallet restores only when the
 * guard passes it (validator accounts and high-frequency wallets are dropped). Dropped entries are counted, not
 * restored as something else. A guard outage fails the whole restore before anything is wiped.
 */
async function restorableWallets(
  userId: string,
  plan: { validators: BackupValidator[]; wallets: BackupWallet[] },
): Promise<{ validators: BackupValidator[]; wallets: BackupWallet[]; validatorsSkipped: number; walletsSkipped: number }> {
  const maxWallets = Number(process.env['MAX_WALLETS_PER_USER'] ?? 50);
  if (plan.wallets.length > maxWallets) throw new RestoreLimitError(maxWallets);
  const eligibility = async (address: string) => {
    try {
      return await checkWalletEligibility(address);
    } catch (err) {
      throw new EligibilityCheckUnavailableError(err);
    }
  };

  const kept = new Set<string>();
  if (plan.validators.length > 0 && (await userHasModule(userId, 'validators'))) {
    for (const v of plan.validators) {
      const r = await eligibility(v.voteAddress);
      if (!r.ok && r.reason === 'validator' && r.validator.vote === v.voteAddress && r.validator.identity === v.identityAddress) kept.add(v.id);
    }
  }

  const wallets: BackupWallet[] = [];
  let walletsSkipped = 0;
  for (const w of plan.wallets) {
    if (isValidatorKind(w.kind)) {
      if (kept.has(w.validatorId!)) wallets.push(w);
      continue;
    }
    if ((await eligibility(w.address)).ok) wallets.push(w);
    else walletsSkipped += 1;
  }
  return {
    validators: plan.validators.filter((v) => kept.has(v.id)),
    wallets,
    validatorsSkipped: plan.validators.length - kept.size,
    walletsSkipped,
  };
}
