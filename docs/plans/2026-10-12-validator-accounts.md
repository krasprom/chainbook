# Validator Accounts (vote + identity) Implementation Plan

**Goal:** Let an entitled user add a Solana validator (vote + identity account) and get a per-epoch accounting ledger — inflation commission, block rewards, Jito MEV claims, vote fees, real transfers, and explicit unreconciled residuals — without ever paging through vote transactions, packaged as a module that can be switched off per user without touching core behavior.

**Architecture:** Core gets three narrow extension points (wallet-kind sync/reset registry, validator-import hook, module/feature registry) plus a generic `user_entitlements` table. Everything validator-specific lives in `backend/src/modules/validators/` and `frontend/src/modules/validators/`. The module runs its own epoch-cursor sync: RPC `getInflationReward` for the vote account, Trillium per-epoch stats (shared DB cache) for historical block rewards / vote cost, RPC leader-slot blocks for the last closed epoch, Jito `ClaimStatus` PDA for MEV claims, and balance reconciliation (GTFA epoch-boundary anchors) that scans transactions only inside windows where the balance does not add up. Results land in the ordinary `transfers` table as synthetic `epoch:<N>:<TYPE>` rows plus real rows ingested through the existing normalize/insert pipeline.

**Tech Stack:** Node 22 / TypeScript strict (`noUncheckedIndexedAccess`), Express, Drizzle ORM + Postgres (PGlite in tests), Zod, Vitest + Supertest, Helius RPC (incl. Helius-only `getTransactionsForAddress`), Helius Enhanced `POST /v0/transactions`, Trillium API, `@solana/addresses` 2.3.0 (PDA), Vue 3 + Pinia + Vite.

**Spec:** `docs/specs/2026-10-12-validator-accounts-design.md` — read it in full, including "Plan-time amendments" (1–13) and "Verified on mainnet", which override earlier sections where they differ.

## Global Constraints

- Feature name: `'validators'`. Global kill switch env `VALIDATORS_ENABLED`, default enabled, code reads `process.env['VALIDATORS_ENABLED'] !== 'false'`.
- Wallet kinds: `'wallet' | 'validator_vote' | 'validator_identity'`; `wallets.validator_id` set iff kind is a validator kind (DB check constraint).
- Synthetic rows: `signature = 'epoch:<N>:<TYPE>:<walletAddress>'` (address suffix keeps signatures globally unique — the tax export nets by signature across wallets), `source = 'validator_epoch'`, `mint = SOL_MINT_NORMALIZED` (`So11111111111111111111111111111111111111111`), `decimals = 9`, empty counterparty, `slot` always set (amendment 13). Types: `VALIDATOR_INFLATION`, `BLOCK_REWARD`, `VOTE_FEES`, `VALIDATOR_UNRECONCILED`. `MEV_COMMISSION` is only ever a forced type on a real claim tx (amendment 11).
- Jito tip-distribution program `4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7`; TDA seeds `["TIP_DISTRIBUTION_ACCOUNT", vote, epoch_u64_le]`; ClaimStatus seeds `["CLAIM_STATUS", vote, tda]`.
- Trillium first epoch `552`; `getInflationReward` history floor `150`; reconcile tolerance `0.01 SOL = 10_000_000` lamports; vote-fee bound `5000` lamports × slots; slots per epoch `432_000`; epoch start slot = `epoch × 432_000` (mainnet has no warmup — `backend/src/lib/solana-epoch.ts`).
- Epoch statuses: `done` | `partial` (terminal, pre-coverage) | `retry` (Trillium temporarily unavailable) | `error` (RPC failure).
- Core must never import from `backend/src/modules/**` except `backend/src/index.ts` (process entry). `createApp()` with no args = module off.
- Activity Log stays vendor-neutral ("external validator statistics source"); Trillium attribution (CC BY 4.0) only in UI.
- Repo conventions (docs/context.md): English in code/commits/docs; comments only one-line WHY; Zod at every input boundary; Drizzle helpers (`inArray`, `eq`, …) — never `= ANY(${arr})`; no `font-style: italic`; mobile-only tweaks only under `≤720px`/`useIsMobile()`; commit straight to `master`, never push without the user saying so.
- New backend dependency ⇒ regenerate `backend/package-lock.json` with `cd backend && npm install --package-lock-only --workspaces=false` (docs/context.md don't-do).
- Run before every commit: `npm run typecheck` (root) and the touched test files; full `npm test --workspace=backend` at the end of each phase.

## Review Focus

1. **A validator wallet exists in the DB while the module is off (or the entitlement lapsed).** Expect: its sync is a silent no-op (`sync_status` = `synced`, message `module disabled`), "Sync all" keeps syncing every other wallet, the ledger still shows its rows. → Task 3 test `module-off sync is a no-op and other wallets still sync`.
2. **User pastes a validator address whose other half (or itself) is already a plain wallet.** Expect `409 wallet_exists` and nothing inserted (no orphan `validators` row). → Task 9 test `409 wallet_exists leaves no partial rows`.
3. **User categorised or annotated an epoch row, then the epoch is re-processed (retry → done, or Find transactions).** Expect the row keeps its id, so the category/note survives. → Task 7 test `re-processing keeps synthetic row ids`.
4. **Trillium is down for some epochs in the middle of a backfill.** Expect those epochs `retry`, later epochs still processed, a re-run processes only the `retry` epochs plus new ones, and never duplicates rows. → Task 7 test `retry epochs are re-processed, done epochs are skipped`.
5. **Synthetic `epoch:*` rows flow through UI and exports.** Expect no Solscan tx link / Explain button, an "Epoch N" chip instead of a counterparty, and the tax export tags them (income / fee) without crashing on the non-base58 signature. → Task 9 test `tax tags for validator types` + Task 11 test `synthetic signature helpers`.

---

## Phase A — Core extension points (module absent ⇒ zero behavior change)

### Task 1: Schema + migration 0029

**Files:**
- Create: `backend/src/db/drizzle/0029_validator_module.sql`
- Modify: `backend/src/db/drizzle/meta/_journal.json` (append idx 29)
- Modify: `backend/src/db/schema.ts` (new tables before `wallets`; two columns on `wallets`)
- Test: `backend/tests/validator-schema.test.ts`

**Interfaces:**
- Produces (Drizzle tables, exported from `schema.ts`): `userEntitlements`, `validators`, `validatorEpochs`, `validatorEpochStats`; `wallets.kind`, `wallets.validatorId`; types `Validator = typeof validators.$inferSelect`, `ValidatorEpoch = typeof validatorEpochs.$inferSelect`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/validator-schema.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, validatorEpochs, validatorEpochStats, userEntitlements } from '../src/db/schema.js';

async function mkUser(): Promise<string> {
  const [u] = await getDb().insert(users).values({ email: `u${Math.random()}@x.io` }).returning({ id: users.id });
  return u!.id;
}

describe('validator module schema', () => {
  beforeEach(async () => { await setupTestDb(); });

  it('plain wallets default to kind=wallet with no validator', async () => {
    const userId = await mkUser();
    const [w] = await getDb().insert(wallets).values({ userId, address: 'A'.repeat(32), label: 'W' }).returning();
    expect(w!.kind).toBe('wallet');
    expect(w!.validatorId).toBeNull();
  });

  it('validator wallets require validator_id and cascade on validator delete', async () => {
    const db = getDb();
    const userId = await mkUser();
    const [v] = await db.insert(validators).values({ userId, voteAddress: 'V'.repeat(32), identityAddress: 'I'.repeat(32), label: 'Val' }).returning();
    await db.insert(wallets).values([
      { userId, address: 'V'.repeat(32), label: 'Val', kind: 'validator_vote', validatorId: v!.id },
      { userId, address: 'I'.repeat(32), label: 'Val', kind: 'validator_identity', validatorId: v!.id },
    ]);
    await expect(
      db.insert(wallets).values({ userId, address: 'X'.repeat(32), label: 'bad', kind: 'validator_vote' }),
    ).rejects.toThrow();
    await expect(
      db.insert(wallets).values({ userId, address: 'Y'.repeat(32), label: 'bad', kind: 'wallet', validatorId: v!.id }),
    ).rejects.toThrow();
    await db.insert(validatorEpochs).values({ validatorId: v!.id, epoch: 900, status: 'done', source: 'rpc' });
    await db.delete(validators).where(sql`${validators.id} = ${v!.id}`);
    const left = await db.select().from(wallets);
    expect(left).toHaveLength(0);
    expect(await db.select().from(validatorEpochs)).toHaveLength(0);
  });

  it('stores bigint lamports and entitlements', async () => {
    const db = getDb();
    const userId = await mkUser();
    await db.insert(validatorEpochStats).values({
      voteAddress: 'V'.repeat(32), epoch: 1050, identityAddress: 'I'.repeat(32),
      blockRewardLamports: 28_162_420_000n, voteCostLamports: null, mevToValidatorLamports: 12_278_080_000n, inflationLamports: 10_334_260_000n,
    });
    const [row] = await db.select().from(validatorEpochStats);
    expect(row!.blockRewardLamports).toBe(28_162_420_000n);
    expect(row!.voteCostLamports).toBeNull();
    await db.insert(userEntitlements).values({ userId, feature: 'validators', source: 'admin' });
    await expect(db.insert(userEntitlements).values({ userId, feature: 'validators', source: 'stripe' })).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-schema.test.ts`
Expected: FAIL — `validators` is not exported from `schema.ts`.

- [ ] **Step 3: Write the migration**

```sql
-- backend/src/db/drizzle/0029_validator_module.sql
-- Validator module (vote + identity accounts) + generic per-user entitlements.
-- Tables always exist; they stay empty unless the module is enabled.
CREATE TABLE IF NOT EXISTS "user_entitlements" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "feature" text NOT NULL,
  "source" text NOT NULL DEFAULT 'admin',
  "granted_at" timestamptz NOT NULL DEFAULT NOW(),
  "expires_at" timestamptz,
  CONSTRAINT "user_entitlements_pkey" PRIMARY KEY ("user_id", "feature"),
  CONSTRAINT "user_entitlements_source_check" CHECK ("source" IN ('admin', 'billing'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validators" (
  "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "vote_address" text NOT NULL,
  "identity_address" text NOT NULL,
  "label" text NOT NULL,
  "color" text NOT NULL DEFAULT 'slate',
  "first_epoch" integer,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validators_user_vote_key" UNIQUE ("user_id", "vote_address")
);
--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'wallet';
--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "validator_id" uuid REFERENCES "validators"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "wallets" DROP CONSTRAINT IF EXISTS "wallets_kind_check";
--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_kind_check" CHECK (
  ("kind" = 'wallet' AND "validator_id" IS NULL)
  OR ("kind" IN ('validator_vote', 'validator_identity') AND "validator_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_wallets_validator" ON "wallets" ("validator_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validator_epochs" (
  "validator_id" uuid NOT NULL REFERENCES "validators"("id") ON DELETE CASCADE,
  "epoch" integer NOT NULL,
  "status" text NOT NULL,
  "source" text NOT NULL,
  "inflation_lamports" bigint,
  "mev_lamports" bigint,
  "block_reward_lamports" bigint,
  "vote_cost_lamports" bigint,
  "vote_residual_lamports" bigint,
  "identity_residual_lamports" bigint,
  "vote_balance_after" bigint,
  "vote_effective_slot" bigint,
  "identity_balance_start" bigint,
  "identity_balance_end" bigint,
  "processed_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validator_epochs_pkey" PRIMARY KEY ("validator_id", "epoch"),
  CONSTRAINT "validator_epochs_status_check" CHECK ("status" IN ('done', 'partial', 'retry', 'error')),
  CONSTRAINT "validator_epochs_source_check" CHECK ("source" IN ('rpc', 'trillium', 'mixed'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validator_epoch_stats" (
  "vote_address" text NOT NULL,
  "epoch" integer NOT NULL,
  "identity_address" text NOT NULL,
  "block_reward_lamports" bigint NOT NULL,
  "vote_cost_lamports" bigint,
  "mev_to_validator_lamports" bigint NOT NULL,
  "inflation_lamports" bigint NOT NULL,
  "fetched_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validator_epoch_stats_pkey" PRIMARY KEY ("vote_address", "epoch")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_validator_epoch_stats_epoch" ON "validator_epoch_stats" ("epoch");
```

Append to `backend/src/db/drizzle/meta/_journal.json` `entries` (after idx 28, keep valid JSON — add a comma after the idx-28 object):

```json
    { "idx": 29, "version": "7", "when": 1782345600000, "tag": "0029_validator_module", "breakpoints": true }
```

- [ ] **Step 4: Add the Drizzle tables to `schema.ts`**

Ensure `bigint` and `check` are imported from `drizzle-orm/pg-core` (add to the existing import list if missing). Insert **before** `export const wallets = pgTable(`:

```ts
// ─── ENTITLEMENTS (per-user paid modules) ───────────────────────

export const userEntitlements = pgTable(
  'user_entitlements',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    feature: text('feature').notNull(),
    source: text('source').notNull().default('admin'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().default(now),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.feature], name: 'user_entitlements_pkey' }),
    sourceCheck: check('user_entitlements_source_check', sql`${t.source} IN ('admin', 'billing')`),
  }),
);

// ─── VALIDATORS (vote + identity pair; module-owned data) ───────

export const validators = pgTable(
  'validators',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    voteAddress: text('vote_address').notNull(),
    identityAddress: text('identity_address').notNull(),
    label: text('label').notNull(),
    color: text('color').notNull().default('slate'),
    /** First epoch with a getInflationReward record — cached binary-search result. */
    firstEpoch: integer('first_epoch'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    userVoteUq: unique('validators_user_vote_key').on(t.userId, t.voteAddress),
  }),
);
export type Validator = typeof validators.$inferSelect;
```

Add to the `wallets` column object (after `internal`):

```ts
    kind: text('kind').notNull().default('wallet'),
    validatorId: uuid('validator_id').references(() => validators.id, { onDelete: 'cascade' }),
```

Add to the `wallets` index callback object:

```ts
    kindCheck: check(
      'wallets_kind_check',
      sql`(${t.kind} = 'wallet' AND ${t.validatorId} IS NULL) OR (${t.kind} IN ('validator_vote', 'validator_identity') AND ${t.validatorId} IS NOT NULL)`,
    ),
    validatorIdx: index('idx_wallets_validator').on(t.validatorId),
```

Insert **after** the `wallets` table:

```ts
export const validatorEpochs = pgTable(
  'validator_epochs',
  {
    validatorId: uuid('validator_id').notNull().references(() => validators.id, { onDelete: 'cascade' }),
    epoch: integer('epoch').notNull(),
    status: text('status').notNull(),
    source: text('source').notNull(),
    inflationLamports: bigint('inflation_lamports', { mode: 'bigint' }),
    mevLamports: bigint('mev_lamports', { mode: 'bigint' }),
    blockRewardLamports: bigint('block_reward_lamports', { mode: 'bigint' }),
    voteCostLamports: bigint('vote_cost_lamports', { mode: 'bigint' }),
    voteResidualLamports: bigint('vote_residual_lamports', { mode: 'bigint' }),
    identityResidualLamports: bigint('identity_residual_lamports', { mode: 'bigint' }),
    voteBalanceAfter: bigint('vote_balance_after', { mode: 'bigint' }),
    voteEffectiveSlot: bigint('vote_effective_slot', { mode: 'number' }),
    identityBalanceStart: bigint('identity_balance_start', { mode: 'bigint' }),
    identityBalanceEnd: bigint('identity_balance_end', { mode: 'bigint' }),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.validatorId, t.epoch], name: 'validator_epochs_pkey' }),
    statusCheck: check('validator_epochs_status_check', sql`${t.status} IN ('done', 'partial', 'retry', 'error')`),
    sourceCheck: check('validator_epochs_source_check', sql`${t.source} IN ('rpc', 'trillium', 'mixed')`),
  }),
);
export type ValidatorEpoch = typeof validatorEpochs.$inferSelect;

// Shared, user-independent cache of Trillium per-epoch validator stats.
export const validatorEpochStats = pgTable(
  'validator_epoch_stats',
  {
    voteAddress: text('vote_address').notNull(),
    epoch: integer('epoch').notNull(),
    identityAddress: text('identity_address').notNull(),
    blockRewardLamports: bigint('block_reward_lamports', { mode: 'bigint' }).notNull(),
    voteCostLamports: bigint('vote_cost_lamports', { mode: 'bigint' }),
    mevToValidatorLamports: bigint('mev_to_validator_lamports', { mode: 'bigint' }).notNull(),
    inflationLamports: bigint('inflation_lamports', { mode: 'bigint' }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.voteAddress, t.epoch], name: 'validator_epoch_stats_pkey' }),
    epochIdx: index('idx_validator_epoch_stats_epoch').on(t.epoch),
  }),
);
```

- [ ] **Step 5: Run test to verify it passes; migrate the dev DB**

Run: `npm test --workspace=backend -- tests/validator-schema.test.ts` → PASS.
Run: `npm run typecheck` → clean.
Run: `npm run migrate` (dev DB must get the migration too — memory rule).

- [ ] **Step 6: Commit**

```bash
git add backend/src/db/drizzle/0029_validator_module.sql backend/src/db/drizzle/meta/_journal.json backend/src/db/schema.ts backend/tests/validator-schema.test.ts
git commit -m "feat(db): validator module + entitlements schema (migration 0029)"
```

---

### Task 2: Entitlements + module registry + `/me` features + admin grant/revoke

**Files:**
- Create: `backend/src/services/entitlements.ts`
- Create: `backend/src/services/module-registry.ts`
- Modify: `backend/src/routes/auth.ts:383-395` (`GET /me`)
- Modify: `backend/src/routes/admin.ts` (`GET /users` adds `features`; new POST/DELETE entitlement routes)
- Test: `backend/tests/entitlements.test.ts`

**Interfaces:**
- Produces (`services/entitlements.ts`): `FEATURES` (`readonly ['validators']`), `type Feature`, `hasEntitlement(userId: string, feature: Feature, now?: Date): Promise<boolean>`, `listActiveEntitlements(userId: string, now?: Date): Promise<Feature[]>`, `grantEntitlement(userId: string, feature: Feature, opts: { source: 'admin' | 'billing'; expiresAt?: Date | null }): Promise<void>`, `revokeEntitlement(userId: string, feature: Feature): Promise<void>`.
- Produces (`services/module-registry.ts`): `markModuleEnabled(f: Feature): void`, `isModuleEnabled(f: Feature): boolean`, `featureForKind(kind: string): Feature | null`, `userHasModule(userId: string, f: Feature): Promise<boolean>`, `featuresForUser(userId: string): Promise<Feature[]>`, `interface WalletKindHandler { sync(userId: string, wallet: Wallet): Promise<{ inserted: number; total: number }>; reset(userId: string, wallet: Wallet): Promise<void> }`, `registerWalletKindHandler(kind: string, h: WalletKindHandler): void`, `getWalletKindHandler(kind: string): WalletKindHandler | undefined`, `interface ValidatorPair { vote: string; identity: string }`, `type ValidatorImportHook = (args: { userId: string; label: string; color: string; validator: ValidatorPair }) => Promise<{ status: number; body: unknown }>`, `registerValidatorImportHook(h: ValidatorImportHook): void`, `getValidatorImportHook(): ValidatorImportHook | null`, `_resetModuleRegistryForTests(): void`.
- `GET /api/auth/me` → `{ user: { ...publicUser, features: Feature[] } }`.
- `POST /api/admin/users/:id/entitlements` body `{ feature }` → 204; `DELETE /api/admin/users/:id/entitlements/:feature` → 204; `GET /api/admin/users` rows gain `features: string[]`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/entitlements.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import { hasEntitlement, grantEntitlement, revokeEntitlement, listActiveEntitlements } from '../src/services/entitlements.js';
import { markModuleEnabled, featuresForUser, _resetModuleRegistryForTests, featureForKind } from '../src/services/module-registry.js';

const app = createApp();
let token = '';
let userId = '';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  _resetModuleRegistryForTests();
  await setupTestDb();
  const reg = await request(app).post('/api/auth/register').send({ email: 'e@x.io', password: 'secret123', name: 'E' });
  token = reg.body.token;
  userId = reg.body.user.id;
});

describe('entitlements', () => {
  it('grant, expiry and revoke', async () => {
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    expect(await hasEntitlement(userId, 'validators')).toBe(true);
    await grantEntitlement(userId, 'validators', { source: 'billing', expiresAt: new Date(Date.now() - 1000) });
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
    expect(await listActiveEntitlements(userId)).toEqual([]);
    await grantEntitlement(userId, 'validators', { source: 'admin', expiresAt: null });
    await revokeEntitlement(userId, 'validators');
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
  });

  it('features = active entitlements ∩ enabled modules', async () => {
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    expect(await featuresForUser(userId)).toEqual([]);
    markModuleEnabled('validators');
    expect(await featuresForUser(userId)).toEqual(['validators']);
    expect(featureForKind('validator_vote')).toBe('validators');
    expect(featureForKind('wallet')).toBeNull();
  });

  it('GET /api/auth/me returns features', async () => {
    markModuleEnabled('validators');
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    const r = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.user.features).toEqual(['validators']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/entitlements.test.ts`
Expected: FAIL — cannot resolve `../src/services/entitlements.js`.

- [ ] **Step 3: Implement `entitlements.ts`**

```ts
// backend/src/services/entitlements.ts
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
```

- [ ] **Step 4: Implement `module-registry.ts`**

```ts
// backend/src/services/module-registry.ts
import type { Wallet } from '../db/schema.js';
import { hasEntitlement, listActiveEntitlements, type Feature } from './entitlements.js';

const enabledModules = new Set<Feature>();

export function markModuleEnabled(f: Feature): void {
  enabledModules.add(f);
}

export function isModuleEnabled(f: Feature): boolean {
  return enabledModules.has(f);
}

export function featureForKind(kind: string): Feature | null {
  return kind === 'validator_vote' || kind === 'validator_identity' ? 'validators' : null;
}

export async function userHasModule(userId: string, f: Feature): Promise<boolean> {
  return isModuleEnabled(f) && (await hasEntitlement(userId, f));
}

export async function featuresForUser(userId: string): Promise<Feature[]> {
  return (await listActiveEntitlements(userId)).filter((f) => enabledModules.has(f));
}

export interface WalletKindHandler {
  sync(userId: string, wallet: Wallet): Promise<{ inserted: number; total: number }>;
  /** Clear module state so the next sync rebuilds this wallet from scratch. */
  reset(userId: string, wallet: Wallet): Promise<void>;
}

const kindHandlers = new Map<string, WalletKindHandler>();

export function registerWalletKindHandler(kind: string, h: WalletKindHandler): void {
  kindHandlers.set(kind, h);
}

export function getWalletKindHandler(kind: string): WalletKindHandler | undefined {
  return kindHandlers.get(kind);
}

export interface ValidatorPair {
  vote: string;
  identity: string;
}

export type ValidatorImportHook = (args: {
  userId: string;
  label: string;
  color: string;
  validator: ValidatorPair;
}) => Promise<{ status: number; body: unknown }>;

let validatorImportHook: ValidatorImportHook | null = null;

export function registerValidatorImportHook(h: ValidatorImportHook): void {
  validatorImportHook = h;
}

export function getValidatorImportHook(): ValidatorImportHook | null {
  return validatorImportHook;
}

export function _resetModuleRegistryForTests(): void {
  enabledModules.clear();
  kindHandlers.clear();
  validatorImportHook = null;
}
```

- [ ] **Step 5: `/me` returns features**

In `backend/src/routes/auth.ts` add the import and replace the final `res.json` of `GET /me`:

```ts
import { featuresForUser } from '../services/module-registry.js';
```

```ts
  res.json({ user: { ...toPublicUser(user), features: await featuresForUser(user.id) } });
```

- [ ] **Step 6: Admin endpoints**

In `backend/src/routes/admin.ts` add imports:

```ts
import { z } from 'zod';
import { userEntitlements } from '../db/schema.js';
import { FEATURES, grantEntitlement, revokeEntitlement } from '../services/entitlements.js';
import { isUuid } from '../lib/validation.js';
```

(Skip any import that already exists; merge `userEntitlements` into the existing `../db/schema.js` import.)

Inside `GET /users`, after `allWallets`, load entitlements and attach them:

```ts
    const allEntitlements = await db
      .select({ userId: userEntitlements.userId, feature: userEntitlements.feature, expiresAt: userEntitlements.expiresAt })
      .from(userEntitlements);
    const now = Date.now();
    const featureMap = new Map<string, string[]>();
    for (const e of allEntitlements) {
      if (e.expiresAt && e.expiresAt.getTime() <= now) continue;
      featureMap.set(e.userId, [...(featureMap.get(e.userId) ?? []), e.feature]);
    }
```

and in the `allUsers.map` result object add `features: featureMap.get(u.id) ?? [],`.

Append the routes (before `export default router`):

```ts
// ─── Entitlements (admin-granted module access) ──────────────────────────────

const featureSchema = z.object({ feature: z.enum(FEATURES) });

router.post('/users/:id/entitlements', adminAuth, async (req: Request, res: Response) => {
  const userId = req.params['id'] ?? '';
  if (!isUuid(userId)) {
    res.status(400).json({ error: 'Invalid id: expected a UUID' });
    return;
  }
  const parsed = featureSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  await grantEntitlement(userId, parsed.data.feature, { source: 'admin', expiresAt: null });
  res.status(204).send();
});

router.delete('/users/:id/entitlements/:feature', adminAuth, async (req: Request, res: Response) => {
  const userId = req.params['id'] ?? '';
  const parsed = featureSchema.safeParse({ feature: req.params['feature'] });
  if (!isUuid(userId) || !parsed.success) {
    res.status(400).json({ error: 'Invalid user id or feature' });
    return;
  }
  await revokeEntitlement(userId, parsed.data.feature);
  res.status(204).send();
});
```

- [ ] **Step 7: Run tests**

Run: `npm test --workspace=backend -- tests/entitlements.test.ts tests/admin-rebuild-approve.test.ts` → PASS.
Run: `npm run typecheck` → clean.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/entitlements.ts backend/src/services/module-registry.ts backend/src/routes/auth.ts backend/src/routes/admin.ts backend/tests/entitlements.test.ts
git commit -m "feat(core): per-user entitlements, module registry, /me features, admin grant/revoke"
```

---

### Task 3: Core dispatch — guard, POST/resync/delete wallets, syncWallet, drift, `createApp({ modules })`

**Files:**
- Modify: `backend/src/services/wallet-import-guard.ts` (validator reason + pair)
- Modify: `backend/src/routes/wallets.ts` (POST split, list fields, resync/full-resync dispatch, delete cascade)
- Modify: `backend/src/services/sync.ts` (`syncWallet` dispatch + `markModuleDisabled`)
- Modify: `backend/src/services/wallet-drift.ts:66-68` (only `kind = 'wallet'`)
- Modify: `backend/src/routes/transfers.ts:101-112` (`validatorId` filter)
- Modify: `backend/src/app.ts` (`createApp(opts)`)
- Modify: `backend/tests/wallet-import-guard.test.ts`, `backend/tests/wallet-import-guard-route.test.ts` (new reason shape)
- Test: `backend/tests/wallet-kinds-core.test.ts`

**Interfaces:**
- Consumes: Task 2 registry/entitlements; Task 1 schema.
- Produces: `EligibilityResult` = `{ ok: true } | { ok: false; reason: 'validator'; validator: ValidatorPair } | { ok: false; reason: 'high_frequency'; details?: { txCount?: number; spanSeconds?: number } }`.
- `createApp(opts?: { modules?: Array<(app: Express) => void> }): Express` — module registrars run before the 404 handler.
- `GET /api/wallets` rows gain `kind`, `validatorId`. `GET /api/transfers?validatorId=<uuid>` filters to both validator wallets.
- 422 bodies: `{ error: 'validator_requires_plan', validator }`, `{ error: 'wallet_is_validator', validator }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/wallet-kinds-core.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { validators, wallets, syncStatus } from '../src/db/schema.js';

const guardMock = vi.fn();
vi.mock('../src/services/wallet-import-guard.js', () => ({
  checkWalletEligibility: (...args: unknown[]) => guardMock(...args),
}));

const { createApp } = await import('../src/app.js');
const { syncWallet } = await import('../src/services/sync.js');
const { _resetModuleRegistryForTests, markModuleEnabled, registerValidatorImportHook, registerWalletKindHandler } =
  await import('../src/services/module-registry.js');
const { grantEntitlement } = await import('../src/services/entitlements.js');

const app = createApp();
const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
let token = '';
let userId = '';

async function seedValidator(): Promise<{ voteWalletId: string; identityWalletId: string; validatorId: string }> {
  const db = getDb();
  const [v] = await db.insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'Val' }).returning();
  const ws = await db.insert(wallets).values([
    { userId, address: VOTE, label: 'Val', kind: 'validator_vote', validatorId: v!.id },
    { userId, address: IDENT, label: 'Val', kind: 'validator_identity', validatorId: v!.id },
  ]).returning();
  return { voteWalletId: ws[0]!.id, identityWalletId: ws[1]!.id, validatorId: v!.id };
}

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  delete process.env['HELIUS_API_KEY'];
  _resetModuleRegistryForTests();
  guardMock.mockReset();
  await setupTestDb();
  const reg = await request(app).post('/api/auth/register').send({ email: 'k@x.io', password: 'secret123', name: 'K' });
  token = reg.body.token;
  userId = reg.body.user.id;
});

describe('core wallet-kind dispatch', () => {
  it('validator address without module → 422 validator_requires_plan', async () => {
    guardMock.mockResolvedValueOnce({ ok: false, reason: 'validator', validator: { vote: VOTE, identity: IDENT } });
    const r = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'V' });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: 'validator_requires_plan', validator: { vote: VOTE, identity: IDENT } });
  });

  it('entitled user without asValidator → 422 wallet_is_validator; with it → hook result', async () => {
    markModuleEnabled('validators');
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    const hook = vi.fn().mockResolvedValue({ status: 201, body: { ok: 1 } });
    registerValidatorImportHook(hook);
    guardMock.mockResolvedValue({ ok: false, reason: 'validator', validator: { vote: VOTE, identity: IDENT } });
    const a = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: IDENT, label: 'V' });
    expect(a.status).toBe(422);
    expect(a.body.error).toBe('wallet_is_validator');
    const b = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: IDENT, label: 'V', asValidator: true });
    expect(b.status).toBe(201);
    expect(hook).toHaveBeenCalledWith({ userId, label: 'V', color: 'slate', validator: { vote: VOTE, identity: IDENT } });
  });

  it('module-off sync is a no-op and other wallets still sync', async () => {
    const { voteWalletId } = await seedValidator();
    const res = await syncWallet(userId, voteWalletId);
    expect(res).toEqual({ inserted: 0, total: 0 });
    const [st] = await getDb().select().from(syncStatus).where(eq(syncStatus.walletId, voteWalletId));
    expect(st!.status).toBe('synced');
    expect(st!.errorMessage).toBe('module disabled');
  });

  it('entitled + handler registered → syncWallet delegates', async () => {
    const { voteWalletId } = await seedValidator();
    markModuleEnabled('validators');
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    const sync = vi.fn().mockResolvedValue({ inserted: 3, total: 3 });
    registerWalletKindHandler('validator_vote', { sync, reset: vi.fn() });
    expect(await syncWallet(userId, voteWalletId)).toEqual({ inserted: 3, total: 3 });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('resync of a validator wallet without module → 422; delete removes both wallets', async () => {
    const { voteWalletId } = await seedValidator();
    const r = await request(app).post(`/api/wallets/${voteWalletId}/resync`).set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('validator_requires_plan');
    const d = await request(app).delete(`/api/wallets/${voteWalletId}`).set('Authorization', `Bearer ${token}`);
    expect(d.status).toBe(204);
    expect(await getDb().select().from(wallets)).toHaveLength(0);
    expect(await getDb().select().from(validators)).toHaveLength(0);
  });

  it('GET /api/wallets exposes kind + validatorId; createApp() mounts no module routes', async () => {
    const { validatorId } = await seedValidator();
    const r = await request(app).get('/api/wallets').set('Authorization', `Bearer ${token}`);
    expect(r.body.map((w: { kind: string }) => w.kind).sort()).toEqual(['validator_identity', 'validator_vote']);
    expect(r.body[0].validatorId).toBe(validatorId);
    const m = await request(app).get(`/api/validators/${validatorId}/epochs`).set('Authorization', `Bearer ${token}`);
    expect(m.status).toBe(404);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/wallet-kinds-core.test.ts`
Expected: FAIL — first test gets `wallet_ineligible`, sync test throws `HELIUS_API_KEY not set`.

- [ ] **Step 3: Guard returns the validator pair**

In `backend/src/services/wallet-import-guard.ts` replace `EligibilityResult`, `ValidatorSets`, `getValidatorSets`' `sets` construction, and Rule A:

```ts
import type { ValidatorPair } from './module-registry.js';

export type EligibilityResult =
  | { ok: true }
  | { ok: false; reason: 'validator'; validator: ValidatorPair }
  | { ok: false; reason: 'high_frequency'; details?: { txCount?: number; spanSeconds?: number } };

interface ValidatorSets {
  identityByVote: Map<string, string>;
  voteByIdentity: Map<string, string>;
}
```

```ts
  const sets: ValidatorSets = {
    identityByVote: new Map(all.map((v) => [v.votePubkey, v.nodePubkey] as const)),
    voteByIdentity: new Map(all.map((v) => [v.nodePubkey, v.votePubkey] as const)),
  };
```

```ts
  // Rule A — validator registry (cached, fast). The caller decides whether the
  // validator module may take it; core never imports it as a plain wallet.
  const sets = await getValidatorSets(opts);
  const identity = sets.identityByVote.get(address);
  if (identity) return { ok: false, reason: 'validator', validator: { vote: address, identity } };
  const vote = sets.voteByIdentity.get(address);
  if (vote) return { ok: false, reason: 'validator', validator: { vote, identity: address } };
```

Update the doc-comment line 1 of the header to "Classifies validator vote/identity accounts (handled by the validator module) and rejects high-frequency wallets".

- [ ] **Step 4: Update existing guard tests to the new shape**

In `backend/tests/wallet-import-guard.test.ts` replace every expectation `{ ok: false, reason: 'validator_vote' }` with `{ ok: false, reason: 'validator', validator: { vote: <thatVote>, identity: <itsNode> } }` and every `{ ok: false, reason: 'validator_identity' }` likewise (use the `votePubkey`/`nodePubkey` the test's mocked `getVoteAccounts` returns). In `backend/tests/wallet-import-guard-route.test.ts`, change any validator-case test to expect `422 { error: 'validator_requires_plan', validator: {...} }` (module is off in that suite). Run: `npm test --workspace=backend -- tests/wallet-import-guard.test.ts tests/wallet-import-guard-route.test.ts` → PASS.

- [ ] **Step 5: `routes/wallets.ts` changes**

Imports (merge into existing):

```ts
import { inArray } from 'drizzle-orm';
import { validators } from '../db/schema.js';
import {
  featureForKind,
  getValidatorImportHook,
  getWalletKindHandler,
  userHasModule,
} from '../services/module-registry.js';
```

Schema: add `asValidator: z.boolean().optional(),` to `createWalletSchema`.

List select: add `kind: wallets.kind, validatorId: wallets.validatorId,` to the `.select({...})` in `GET /`. In the `toPublic` helper at the bottom of the file add the two fields to the returned object:

```ts
    kind: w.kind,
    validatorId: w.validatorId,
```

POST — replace the whole `if (!eligibility.ok) { ... }` block:

```ts
    if (!eligibility.ok) {
      if (eligibility.reason === 'validator') {
        const hook = getValidatorImportHook();
        if (!hook || !(await userHasModule(userId, 'validators'))) {
          res.status(422).json({ error: 'validator_requires_plan', validator: eligibility.validator });
          return;
        }
        if (!body.asValidator) {
          res.status(422).json({ error: 'wallet_is_validator', validator: eligibility.validator });
          return;
        }
        const r = await hook({ userId, label: body.label, color: body.color, validator: eligibility.validator });
        res.status(r.status).json(r.body);
        return;
      }
      res.status(422).json({
        error: 'wallet_ineligible',
        reason: eligibility.reason,
        details: eligibility.details,
      });
      return;
    }
```

Add a shared helper above the resync routes and call it at the top of both `/:id/resync` and `/:id/full-resync`, right after the 404 check:

```ts
// Validator wallets are rebuilt by their module, not by the signature walk.
async function resetViaModule(userId: string, wallet: Wallet, res: Response): Promise<boolean> {
  if (wallet.kind === 'wallet') return false;
  const feature = featureForKind(wallet.kind);
  const handler = getWalletKindHandler(wallet.kind);
  if (!feature || !handler || !(await userHasModule(userId, feature))) {
    res.status(422).json({ error: 'validator_requires_plan' });
    return true;
  }
  await handler.reset(userId, wallet);
  const result = enqueueSync({ userId, walletId: wallet.id });
  res.json({ status: result.queued ? 'queued' : 'already_running', walletId: wallet.id, deletedTransfers: 0 });
  return true;
}
```

```ts
  if (await resetViaModule(userId, wallet, res)) return;
```

DELETE — replace the handler body:

```ts
router.delete('/:id', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const db = getDb();
  const [wallet] = await db
    .select({ id: wallets.id, validatorId: wallets.validatorId })
    .from(wallets)
    .where(and(eq(wallets.id, req.params['id']!), eq(wallets.userId, userId)));
  if (!wallet) {
    res.status(404).json({ error: 'Wallet not found' });
    return;
  }
  // A validator is one object over two wallets: deleting either removes both (cascade).
  if (wallet.validatorId) {
    await db.delete(validators).where(and(eq(validators.id, wallet.validatorId), eq(validators.userId, userId)));
  } else {
    await db.delete(wallets).where(and(eq(wallets.id, wallet.id), eq(wallets.userId, userId)));
  }
  res.status(204).send();
});
```

(Remove the now-unused `inArray` import if typecheck flags it.)

- [ ] **Step 6: `syncWallet` dispatch**

In `backend/src/services/sync.ts` add the import:

```ts
import { featureForKind, getWalletKindHandler, userHasModule } from './module-registry.js';
```

Immediately after `if (!wallet) throw new Error(...)` in `syncWallet` insert:

```ts
  if (wallet.kind !== 'wallet') {
    const feature = featureForKind(wallet.kind);
    const handler = getWalletKindHandler(wallet.kind);
    if (!feature || !handler || !(await userHasModule(userId, feature))) {
      await markModuleDisabled(userId, walletId);
      return { inserted: 0, total: 0 };
    }
    return handler.sync(userId, wallet);
  }
```

Add next to `markSynced`:

```ts
// Frozen module wallet: report "synced" (not an error) so the header pill stays calm.
async function markModuleDisabled(userId: string, walletId: string): Promise<void> {
  const db = getDb();
  await db
    .insert(syncStatus)
    .values({ userId, walletId, status: 'synced', errorMessage: 'module disabled' })
    .onConflictDoUpdate({
      target: [syncStatus.userId, syncStatus.walletId],
      set: { status: 'synced', errorMessage: 'module disabled', updatedAt: new Date() },
    });
}
```

- [ ] **Step 7: Drift only for plain wallets**

In `backend/src/services/wallet-drift.ts` change the wallet query's `.where(eq(wallets.userId, userId))` to:

```ts
    .where(and(eq(wallets.userId, userId), eq(wallets.kind, 'wallet')))
```

(add `and` to the drizzle-orm import if missing).

- [ ] **Step 8: `/api/transfers?validatorId=`**

In `backend/src/routes/transfers.ts` next to `walletIdFilter`:

```ts
  const validatorIdFilter = optionalUuidQuery(q['validatorId'], 'validatorId');
```

and next to the wallet filter push:

```ts
  if (validatorIdFilter) {
    filters.push(
      inArray(
        transfers.walletId,
        db.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.validatorId, validatorIdFilter), eq(wallets.userId, userId))),
      ),
    );
  }
```

(Use the route's existing `db`/`userId` variable names; add `inArray`/`wallets` imports if missing.)

- [ ] **Step 9: `createApp({ modules })`**

In `backend/src/app.ts` change the signature and insert the registrars before the 404 handler:

```ts
export interface CreateAppOptions {
  /** Optional feature modules (e.g. validators). Omitted in tests ⇒ core only. */
  modules?: Array<(app: Express) => void>;
}

export function createApp(opts: CreateAppOptions = {}): Express {
```

```ts
  app.use('/api/admin', adminRoutes);

  for (const register of opts.modules ?? []) register(app);

  app.use((_req, res) => {
```

- [ ] **Step 10: Run tests**

Run: `npm test --workspace=backend -- tests/wallet-kinds-core.test.ts tests/wallet-import-guard.test.ts tests/wallet-import-guard-route.test.ts tests/wallet-drift.test.ts tests/wallet-resync.test.ts` → PASS.
Run: `npm run typecheck` → clean.

- [ ] **Step 11: Commit**

```bash
git add backend/src/services/wallet-import-guard.ts backend/src/routes/wallets.ts backend/src/services/sync.ts backend/src/services/wallet-drift.ts backend/src/routes/transfers.ts backend/src/app.ts backend/tests/wallet-kinds-core.test.ts backend/tests/wallet-import-guard.test.ts backend/tests/wallet-import-guard-route.test.ts
git commit -m "feat(core): wallet-kind dispatch, validator import split, module-aware resync/delete"
```

---

### Task 4: Extract the window pipeline → `ingestEnhancedTransactions`

**Files:**
- Modify: `backend/src/services/sync.ts` (closure `processWindow` → `createWindowProcessor`; new exports)
- Test: `backend/tests/ingest-enhanced.test.ts`; regression: `sync-golden`, `sync-streaming`, `sync-ata-cursor`, `sync-slot-txtype`, `integration`

**Interfaces:**
- Produces: `export async function ingestEnhancedTransactions(userId: string, wallet: Wallet, txs: EnhancedTransaction[], opts?: { forceType?: string }): Promise<{ inserted: number; normalized: number }>`; `export function getSyncHeliusClient(): HeliusClient` (same lazy client + test override as `getHeliusClient`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/ingest-enhanced.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { ingestEnhancedTransactions } from '../src/services/sync.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';

const W = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const FROM = 'EG2ziPBR4uc9MzCLxBmnrE7cozKZV8DTvVSxPWXiQ8vh';

function claimTx(): EnhancedTransaction {
  return {
    description: '', type: 'UNKNOWN', source: 'UNKNOWN', fee: 5000, feePayer: FROM,
    signature: 'PteAbrCTCrUYAsRGsig', slot: 454060133, timestamp: 1791332443,
    nativeTransfers: [{ fromUserAccount: FROM, toUserAccount: W, amount: 12_278_436_540 }],
    tokenTransfers: [], accountData: [], transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;
}

describe('ingestEnhancedTransactions', () => {
  beforeEach(async () => { await setupTestDb(); });

  it('normalizes + inserts from the wallet perspective with a forced type, idempotently', async () => {
    const db = getDb();
    const [u] = await db.insert(users).values({ email: 'i@x.io' }).returning();
    const [w] = await db.insert(wallets).values({ userId: u!.id, address: W, label: 'v' }).returning();
    const first = await ingestEnhancedTransactions(u!.id, w!, [claimTx()], { forceType: 'MEV_COMMISSION' });
    expect(first.inserted).toBe(1);
    const again = await ingestEnhancedTransactions(u!.id, w!, [claimTx()], { forceType: 'MEV_COMMISSION' });
    expect(again.inserted).toBe(0);
    const rows = await db.select().from(transfers);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('MEV_COMMISSION');
    expect(rows[0]!.direction).toBe('in');
    expect(rows[0]!.amountRaw).toBe('12278436540');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/ingest-enhanced.test.ts`
Expected: FAIL — `ingestEnhancedTransactions` is not exported.

- [ ] **Step 3: Refactor `processWindow` into `createWindowProcessor` (no behavior change)**

In `backend/src/services/sync.ts`:

1. Add the processor type and factory at module level (above `syncWallet`). Move the **entire body** of the current `processWindow` closure into `process`, unchanged except for these substitutions: `totalNormalized += …` → `state.normalized += …`; `inserted += …` → `state.inserted += …`; `touchedSigs.add(…)` → `state.touchedSigs.add(…)`; `wallet.address` / `wallet.blockchain` / `walletId` stay as they are (they are now the factory's `wallet` / `walletId`); `prefetchSymbols(client, stillUncached)` → `prefetchSymbols(getClient(), stillUncached)`; and one new line for the forced type (shown).

```ts
interface WindowProcessor {
  process(windowTxs: EnhancedTransaction[]): Promise<void>;
  readonly state: { inserted: number; normalized: number; touchedSigs: Set<string> };
}

async function createWindowProcessor(
  userId: string,
  wallet: Wallet,
  // Lazy: only the unknown-mint branch needs Helius, so SOL-only ingestion works without an API key.
  getClient: () => HeliusClient,
  opts: { forceType?: string } = {},
): Promise<WindowProcessor> {
  const db = getDb();
  const walletId = wallet.id;
  const symbolCache = await getCachedTokenMetadata([]);
  const state = { inserted: 0, normalized: 0, touchedSigs: new Set<string>() };

  const process = async (windowTxs: EnhancedTransaction[]): Promise<void> => {
    // ← body of the former processWindow, verbatim, with the substitutions above
  };

  return { process, state };
}
```

Inside the moved loop `for (const t of normalised) {`, after the existing `forcedType` assignments and before `const priceUsd = …`, add:

```ts
      if (opts.forceType) t.forcedType = opts.forceType;
```

2. In `syncWallet`, delete the old `symbolCache`, `touchedSigs`, `inserted`, `totalNormalized` declarations and the `processWindow` closure; replace with:

```ts
  const wp = await createWindowProcessor(userId, wallet, () => client);
  const processWindow = wp.process;
```

and replace the later uses: `touchedSigs` → `wp.state.touchedSigs`, `inserted` → `wp.state.inserted`, `totalNormalized` → `wp.state.normalized` (in the "No new transactions" check, `recomputeBlockedIfNeeded(userId, …)`, `recomputeSwapTypesForUser(userId, [...…])`, `if (… > 0)` backfill guard, the final log, `clientLog`, and the `return`). `fetchedSigs` and `newestSig` stay local to `syncWallet`.

3. Export the client accessor and the ingestion entry point:

```ts
/** The same lazily-built (or test-overridden) Helius client syncWallet uses. */
export function getSyncHeliusClient(): HeliusClient {
  return getHeliusClient();
}

/** Run already-fetched Enhanced transactions through the normal pipeline for one wallet. */
export async function ingestEnhancedTransactions(
  userId: string,
  wallet: Wallet,
  txs: EnhancedTransaction[],
  opts: { forceType?: string } = {},
): Promise<{ inserted: number; normalized: number }> {
  if (txs.length === 0) return { inserted: 0, normalized: 0 };
  const wp = await createWindowProcessor(userId, wallet, getHeliusClient, opts);
  await wp.process(txs);
  await recomputeSwapTypesForUser(userId, [...wp.state.touchedSigs]);
  return { inserted: wp.state.inserted, normalized: wp.state.normalized };
}
```

- [ ] **Step 4: Run the new test + the sync regression suites**

Run: `npm test --workspace=backend -- tests/ingest-enhanced.test.ts tests/sync-golden.test.ts tests/sync-streaming.test.ts tests/sync-ata-cursor.test.ts tests/sync-slot-txtype.test.ts tests/integration.test.ts tests/recompute-skip-sync.test.ts` → all PASS (golden output unchanged proves no behavior change).
Run: `npm run typecheck` → clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/sync.ts backend/tests/ingest-enhanced.test.ts
git commit -m "refactor(sync): extract window pipeline; export ingestEnhancedTransactions"
```

**Phase A gate:** `npm test --workspace=backend` (full) and `npm test --workspace=frontend` → PASS. Core with no module behaves exactly as before.

---

## Phase B — Validator module backend

### Task 5: Pure building blocks (constants, epoch math, synthetic rows, reconciliation)

**Files:**
- Create: `backend/src/modules/validators/constants.ts`
- Create: `backend/src/modules/validators/epoch-math.ts`
- Create: `backend/src/modules/validators/synthetic-rows.ts`
- Create: `backend/src/modules/validators/reconcile.ts`
- Test: `backend/tests/validator-pure.test.ts`

**Interfaces:**
- Produces: constants (`JITO_TIP_DISTRIBUTION_PROGRAM`, `VOTE_PROGRAM_ID`, `TRILLIUM_FIRST_EPOCH = 552`, `INFLATION_FIRST_EPOCH = 150`, `VOTE_FEE_LAMPORTS_PER_SLOT = 5000n`, `RECONCILE_TOLERANCE_LAMPORTS = 10_000_000n`, `ANCHOR_SLACK_LAMPORTS = 100_000n`, `SLOTS_PER_EPOCH = 432_000`, `FEATURE = 'validators'`); `epochStartSlot(epoch: number): number`, `epochEndSlot(epoch: number): number`, `solToLamports(sol: number | null | undefined): bigint`, `lamportsToSolString(l: bigint): string`, `absBig(x: bigint): bigint`; `type ValidatorRowType = 'VALIDATOR_INFLATION' | 'BLOCK_REWARD' | 'VOTE_FEES' | 'VALIDATOR_UNRECONCILED'`, `SYNTHETIC_SOURCE = 'validator_epoch'`, `syntheticSignature(epoch: number, type: ValidatorRowType, walletAddress: string): string`, `isSyntheticSignature(sig: string): boolean`, `interface SyntheticInput { userId: string; walletId: string; walletAddress: string; blockchain: string; epoch: number; type: ValidatorRowType; lamports: bigint; slot: number; blockTime: Date; priceUsd: number | null }`, `buildSyntheticRow(i: SyntheticInput): typeof transfers.$inferInsert | null`; `interface BalanceAnchor { slot: number; balance: bigint; reward: bigint }`, `interface JumpInterval { fromSlot: number; toSlot: number; unexplained: bigint }`, `findJumpIntervals(anchors: BalanceAnchor[], slack?: bigint): JumpInterval[]`, `settleVoteCost(i: { voteCost: bigint; residual: bigint; slotsInEpoch: number }): { voteFees: bigint; unreconciled: bigint }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/validator-pure.test.ts
import { describe, it, expect } from 'vitest';
import { epochStartSlot, epochEndSlot, solToLamports, lamportsToSolString } from '../src/modules/validators/epoch-math.js';
import { buildSyntheticRow, syntheticSignature, isSyntheticSignature } from '../src/modules/validators/synthetic-rows.js';
import { findJumpIntervals, settleVoteCost } from '../src/modules/validators/reconcile.js';

describe('epoch math', () => {
  it('mainnet epochs are fixed 432k slots from 0', () => {
    expect(epochStartSlot(1055)).toBe(455_760_000);
    expect(epochEndSlot(1054)).toBe(455_759_999);
  });
  it('SOL ↔ lamports', () => {
    expect(solToLamports(12.27808)).toBe(12_278_080_000n);
    expect(solToLamports(null)).toBe(0n);
    expect(lamportsToSolString(12_278_436_540n)).toBe('12.27843654');
    expect(lamportsToSolString(-5_000n)).toBe('-0.000005');
    expect(lamportsToSolString(2_000_000_000n)).toBe('2');
  });
});

describe('synthetic rows', () => {
  const base = { userId: 'u', walletId: 'w', walletAddress: 'ADDR', blockchain: 'solana', epoch: 1050, slot: 454_031_999, blockTime: new Date(0), priceUsd: 150 };
  it('positive = in, negative = out, zero = no row', () => {
    const inn = buildSyntheticRow({ ...base, type: 'BLOCK_REWARD', lamports: 28_162_420_000n })!;
    expect(inn).toMatchObject({ signature: 'epoch:1050:BLOCK_REWARD:ADDR', direction: 'in', toAddress: 'ADDR', fromAddress: '', amountRaw: '28162420000', amount: '28.16242', decimals: 9, source: 'validator_epoch', slot: '454031999', type: 'BLOCK_REWARD', priceUsd: '150' });
    const out = buildSyntheticRow({ ...base, type: 'VOTE_FEES', lamports: -2_153_700_000n })!;
    expect(out).toMatchObject({ direction: 'out', fromAddress: 'ADDR', toAddress: '', amountRaw: '2153700000' });
    expect(buildSyntheticRow({ ...base, type: 'VOTE_FEES', lamports: 0n })).toBeNull();
  });
  it('signature helpers', () => {
    expect(syntheticSignature(7, 'VALIDATOR_INFLATION', 'ADDR')).toBe('epoch:7:VALIDATOR_INFLATION:ADDR');
    expect(isSyntheticSignature('epoch:7:VOTE_FEES:ADDR')).toBe(true);
    expect(isSyntheticSignature('5Kq…')).toBe(false);
  });
});

describe('reconcile', () => {
  it('flags only intervals that gain without reward or drain beyond vote fees', () => {
    const anchors = [
      { slot: 100, balance: 10_000_000_000n, reward: 0n },
      { slot: 200, balance: 10_000_000_000n - 400_000n + 3_000_000n, reward: 3_000_000n }, // normal: 80 votes paid
      { slot: 300, balance: 12_000_000_000n, reward: 0n },                                  // +2 SOL top-up
      { slot: 400, balance: 9_000_000_000n, reward: 1_000n },                               // −3 SOL withdraw
    ];
    const jumps = findJumpIntervals(anchors);
    expect(jumps.map((j) => [j.fromSlot, j.toSlot])).toEqual([[201, 300], [301, 400]]);
  });
  it('absorbs tolerance-size residual into vote fees, clamps to the per-epoch bound', () => {
    expect(settleVoteCost({ voteCost: 2_000_000_000n, residual: 5_000_000n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 1_995_000_000n, unreconciled: 0n });
    expect(settleVoteCost({ voteCost: 2_000_000_000n, residual: -3_000_000_000n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 2_000_000_000n, unreconciled: -3_000_000_000n });
    const bound = 432_000n * 5_000n;
    expect(settleVoteCost({ voteCost: bound + 1_000_000_000n, residual: 0n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: bound, unreconciled: -1_000_000_000n });
    expect(settleVoteCost({ voteCost: -500_000_000n, residual: 0n, slotsInEpoch: 432_000 }))
      .toEqual({ voteFees: 0n, unreconciled: 500_000_000n });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-pure.test.ts` → FAIL (modules missing).

- [ ] **Step 3: Implement**

```ts
// backend/src/modules/validators/constants.ts
export const FEATURE = 'validators' as const;
export const JITO_TIP_DISTRIBUTION_PROGRAM = '4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7';
export const VOTE_PROGRAM_ID = 'Vote111111111111111111111111111111111111111';
export const TRILLIUM_FIRST_EPOCH = 552;
export const TRILLIUM_BASE_URL = 'https://api.trillium.so';
export const INFLATION_FIRST_EPOCH = 150;
export const SLOTS_PER_EPOCH = 432_000;
export const VOTE_FEE_LAMPORTS_PER_SLOT = 5_000n;
export const RECONCILE_TOLERANCE_LAMPORTS = 10_000_000n;
export const ANCHOR_SLACK_LAMPORTS = 100_000n;
// One full-mode GTFA scan of an epoch: ~432k txs at 10 credits per 100.
export const FULL_EPOCH_SCAN_CREDITS = 43_200;
```

```ts
// backend/src/modules/validators/epoch-math.ts
import { SLOTS_PER_EPOCH } from './constants.js';

export function epochStartSlot(epoch: number): number {
  return epoch * SLOTS_PER_EPOCH;
}

export function epochEndSlot(epoch: number): number {
  return (epoch + 1) * SLOTS_PER_EPOCH - 1;
}

export function solToLamports(sol: number | null | undefined): bigint {
  if (sol == null || !Number.isFinite(sol)) return 0n;
  return BigInt(Math.round(sol * 1e9));
}

export function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

export function lamportsToSolString(l: bigint): string {
  const a = absBig(l);
  const whole = a / 1_000_000_000n;
  const frac = (a % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${l < 0n ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
```

```ts
// backend/src/modules/validators/synthetic-rows.ts
import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import type { transfers } from '../../db/schema.js';
import { absBig, lamportsToSolString } from './epoch-math.js';

export type ValidatorRowType = 'VALIDATOR_INFLATION' | 'BLOCK_REWARD' | 'VOTE_FEES' | 'VALIDATOR_UNRECONCILED';
export const SYNTHETIC_SOURCE = 'validator_epoch';

// Address suffix: the tax export nets rows by signature across wallets, so epoch rows must never collide.
export function syntheticSignature(epoch: number, type: ValidatorRowType, walletAddress: string): string {
  return `epoch:${epoch}:${type}:${walletAddress}`;
}

export function isSyntheticSignature(sig: string): boolean {
  return sig.startsWith('epoch:');
}

export interface SyntheticInput {
  userId: string;
  walletId: string;
  walletAddress: string;
  blockchain: string;
  epoch: number;
  type: ValidatorRowType;
  /** Signed: positive = into the wallet, negative = out of it. */
  lamports: bigint;
  slot: number;
  blockTime: Date;
  priceUsd: number | null;
}

export function buildSyntheticRow(i: SyntheticInput): typeof transfers.$inferInsert | null {
  if (i.lamports === 0n) return null;
  const direction = i.lamports > 0n ? 'in' : 'out';
  const abs = absBig(i.lamports);
  return {
    userId: i.userId,
    walletId: i.walletId,
    signature: syntheticSignature(i.epoch, i.type, i.walletAddress),
    blockTime: i.blockTime,
    direction,
    fromAddress: direction === 'in' ? '' : i.walletAddress,
    toAddress: direction === 'in' ? i.walletAddress : '',
    mint: SOL_MINT_NORMALIZED,
    symbol: 'SOL',
    amount: lamportsToSolString(abs),
    amountRaw: abs.toString(),
    decimals: 9,
    type: i.type,
    priceUsd: i.priceUsd != null ? String(i.priceUsd) : null,
    blockchain: i.blockchain,
    source: SYNTHETIC_SOURCE,
    txSource: null,
    slot: String(i.slot),
    txType: i.type,
    rawData: null,
    syncedAt: new Date(),
    isSpam: false,
    spamReason: null,
    isRentOverhead: false,
  };
}
```

```ts
// backend/src/modules/validators/reconcile.ts
import { ANCHOR_SLACK_LAMPORTS, RECONCILE_TOLERANCE_LAMPORTS, VOTE_FEE_LAMPORTS_PER_SLOT } from './constants.js';
import { absBig } from './epoch-math.js';

export interface BalanceAnchor {
  slot: number;
  /** Balance at the end of `slot` (block-reward postBalance, or a tx preBalance). */
  balance: bigint;
  /** Block reward credited in `slot` (0 for non-leader anchors). */
  reward: bigint;
}

export interface JumpInterval {
  fromSlot: number;
  toSlot: number;
  unexplained: bigint;
}

/** Between anchors the identity may only lose vote fees; anything else hides a real transfer. */
export function findJumpIntervals(anchors: BalanceAnchor[], slack: bigint = ANCHOR_SLACK_LAMPORTS): JumpInterval[] {
  const sorted = [...anchors].sort((a, b) => a.slot - b.slot);
  const out: JumpInterval[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const delta = b.balance - b.reward - a.balance;
    const maxDrain = BigInt(b.slot - a.slot) * VOTE_FEE_LAMPORTS_PER_SLOT + slack;
    if (delta > slack || delta < -maxDrain) out.push({ fromSlot: a.slot + 1, toSlot: b.slot, unexplained: delta });
  }
  return out;
}

/**
 * Balance identity: ΔB = blockRewards − voteFees + transfers + unreconciled.
 * A tolerance-size residual is folded into vote fees (keeps the balance exact);
 * vote fees are clamped to [0, slots × 5000] and the excess moves to unreconciled.
 */
export function settleVoteCost(i: { voteCost: bigint; residual: bigint; slotsInEpoch: number }): {
  voteFees: bigint;
  unreconciled: bigint;
} {
  let voteFees = i.voteCost;
  let unreconciled = i.residual;
  if (unreconciled !== 0n && absBig(unreconciled) <= RECONCILE_TOLERANCE_LAMPORTS) {
    voteFees -= unreconciled;
    unreconciled = 0n;
  }
  const bound = BigInt(i.slotsInEpoch) * VOTE_FEE_LAMPORTS_PER_SLOT;
  const clamped = voteFees < 0n ? 0n : voteFees > bound ? bound : voteFees;
  unreconciled += clamped - voteFees;
  return { voteFees: clamped, unreconciled };
}
```

Check the sign of the clamp: excess fees (`voteFees > bound`) → `clamped − voteFees < 0` → unreconciled decreases, matching the test (`-1_000_000_000n`); negative fees → `clamped − voteFees > 0` → unreconciled increases (`+500_000_000n`).

- [ ] **Step 4: Run test → PASS; typecheck → clean**

Run: `npm test --workspace=backend -- tests/validator-pure.test.ts`, `npm run typecheck`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/validators/constants.ts backend/src/modules/validators/epoch-math.ts backend/src/modules/validators/synthetic-rows.ts backend/src/modules/validators/reconcile.ts backend/tests/validator-pure.test.ts
git commit -m "feat(validators): epoch math, synthetic rows, balance reconciliation primitives"
```

---

### Task 6: Adapters — Trillium, validator RPC, Jito PDAs

**Files:**
- Create: `backend/src/modules/validators/trillium.ts`
- Create: `backend/src/modules/validators/rpc.ts`
- Create: `backend/src/modules/validators/jito.ts`
- Modify: `backend/package.json` (add `"@solana/addresses": "2.3.0"` to `dependencies`), `backend/package-lock.json` (regenerated)
- Create: `backend/tests/fixtures/trillium-epoch-sample.json`
- Test: `backend/tests/validator-adapters.test.ts`

**Interfaces:**
- Produces (`trillium.ts`): `interface TrilliumRow { epoch: number; voteAddress: string; identityAddress: string; blockRewardLamports: bigint; voteCostLamports: bigint | null; mevToValidatorLamports: bigint; inflationLamports: bigint }`, `parseTrilliumEpoch(json: unknown): TrilliumRow[]`, `type TrilliumFetchResult = { kind: 'ok'; rows: TrilliumRow[] } | { kind: 'not_found' } | { kind: 'unavailable'; error: string }`, `fetchTrilliumEpoch(epoch: number, opts?: { fetchImpl?: typeof fetch; baseUrl?: string }): Promise<TrilliumFetchResult>`.
- Produces (`rpc.ts`): `interface ScannedTx { signature: string; slot: number; isVote: boolean; delta: bigint }`, `interface ValidatorRpc { getEpochInfo(): Promise<{ epoch: number; absoluteSlot: number }>; getInflationReward(vote: string, epoch: number): Promise<{ amount: bigint; postBalance: bigint; effectiveSlot: number } | null>; getSlotLeaders(startSlot: number, limit: number): Promise<string[]>; getBlockReward(slot: number, identity: string): Promise<{ lamports: bigint; postBalance: bigint } | null>; getBlockTime(slot: number): Promise<number | null>; getFirstTxAtOrAfter(address: string, slot: number): Promise<{ slot: number; preBalance: bigint } | null>; scanAddressTxs(address: string, fromSlot: number, toSlot: number): AsyncGenerator<ScannedTx>; getSignatures(address: string): Promise<Array<{ signature: string; slot: number }>> }`, `createValidatorRpc(opts?: { rpcUrl?: string; fetchImpl?: typeof fetch }): ValidatorRpc`.
- Produces (`jito.ts`): `tipDistributionAddress(vote: string, epoch: number): Promise<string>`, `claimStatusAddress(vote: string, tda: string): Promise<string>`.

- [ ] **Step 1: Add the dependency and regenerate the backend lockfile**

```bash
cd backend && npm install --package-lock-only --workspaces=false --save-exact @solana/addresses@2.3.0 && cd ..
git diff --stat backend/package.json backend/package-lock.json
```

Expected: `package.json` gains `"@solana/addresses": "2.3.0"`; lockfile changes.

- [ ] **Step 2: Fixture**

```json
[
  {"epoch": 1050, "vote_account_pubkey": "BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x", "identity_pubkey": "6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8", "total_block_rewards_after_burn": 28.16242, "vote_cost": 2.1537, "mev_to_validator": 12.27808, "validator_inflation_reward": 10.33426},
  {"epoch": 1050, "vote_account_pubkey": "OtherVote1111111111111111111111111111111111", "identity_pubkey": "OtherIdent111111111111111111111111111111111", "total_block_rewards_after_burn": 1.5, "vote_cost": null, "mev_to_validator": 0.0, "validator_inflation_reward": 0.2},
  {"epoch": 1050, "vote_account_pubkey": 42, "identity_pubkey": "bad-row"}
]
```

Save as `backend/tests/fixtures/trillium-epoch-sample.json`.

- [ ] **Step 3: Write the failing test**

```ts
// backend/tests/validator-adapters.test.ts
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrilliumEpoch, fetchTrilliumEpoch } from '../src/modules/validators/trillium.js';
import { createValidatorRpc } from '../src/modules/validators/rpc.js';
import { tipDistributionAddress, claimStatusAddress } from '../src/modules/validators/jito.js';
import { VOTE_PROGRAM_ID } from '../src/modules/validators/constants.js';

const here = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(here, 'fixtures', 'trillium-epoch-sample.json'), 'utf-8'));
const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';

function rpcFetch(handler: (method: string, params: unknown[]) => unknown): typeof fetch {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const out = handler(body.method, body.params);
    const payload = out instanceof Error ? { jsonrpc: '2.0', id: 1, error: { code: -32007, message: out.message } } : { jsonrpc: '2.0', id: 1, result: out };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

describe('trillium', () => {
  it('parses lamports, keeps null vote_cost, drops malformed rows', () => {
    const rows = parseTrilliumEpoch(sample);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ epoch: 1050, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 28_162_420_000n, voteCostLamports: 2_153_700_000n, mevToValidatorLamports: 12_278_080_000n, inflationLamports: 10_334_260_000n });
    expect(rows[1]!.voteCostLamports).toBeNull();
  });
  it('maps 404 → not_found and 5xx/network → unavailable', async () => {
    const f404 = vi.fn(async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    expect(await fetchTrilliumEpoch(551, { fetchImpl: f404 })).toEqual({ kind: 'not_found' });
    const f500 = vi.fn(async () => new Response('x', { status: 503 })) as unknown as typeof fetch;
    expect((await fetchTrilliumEpoch(900, { fetchImpl: f500 })).kind).toBe('unavailable');
    const fok = vi.fn(async () => new Response(JSON.stringify(sample), { status: 200 })) as unknown as typeof fetch;
    const ok = await fetchTrilliumEpoch(1050, { fetchImpl: fok });
    expect(ok.kind === 'ok' && ok.rows.length).toBe(2);
  });
});

describe('jito PDAs (verified on mainnet 2026-10-12)', () => {
  it('derives TDA and ClaimStatus', async () => {
    const tda1050 = await tipDistributionAddress(VOTE, 1050);
    expect(tda1050).toBe('HWsGPKknk1vzn1Lcjdk565zhkcspmLqVXGE44XQeLQmF');
    expect(await claimStatusAddress(VOTE, tda1050)).toBe('EAyL9F93xA9MpEqEeofpxVaQ34ggQYk8VF5pswi81yZY');
    const tda1054 = await tipDistributionAddress(VOTE, 1054);
    expect(tda1054).toBe('DNyYK5F6t6ET4PT3381BP35j7TT7mDKgdVmhWjYK3Vk1');
    expect(await claimStatusAddress(VOTE, tda1054)).toBe('84DHiBp2EFQQ4faixLr5f2kCDXKm9v4kZWMnCYdJc3wg');
  });
});

describe('validator rpc', () => {
  it('inflation reward, block reward, skipped slot, GTFA anchor and scan', async () => {
    const rpc = createValidatorRpc({
      rpcUrl: 'http://rpc.test',
      fetchImpl: rpcFetch((method, params) => {
        if (method === 'getInflationReward') return [{ epoch: 1054, effectiveSlot: 455_760_000, amount: 8_460_246_003, postBalance: 9_460_256_003, commission: null }];
        if (method === 'getBlock' && params[0] === 1) return new Error('Slot 1 was skipped');
        if (method === 'getBlock') return { rewards: [{ pubkey: IDENT, lamports: 3_355_895, postBalance: 4_133_609_679, rewardType: 'Fee', commission: null }] };
        if (method === 'getTransactionsForAddress') {
          const p = params[1] as { limit: number; paginationToken?: string };
          const voteTx = { slot: 10, transaction: { signatures: ['voteSig'], message: { accountKeys: [IDENT, VOTE, VOTE_PROGRAM_ID], instructions: [{ programIdIndex: 2 }] } }, meta: { preBalances: [5_678_706_535, 0, 1], postBalances: [5_678_701_535, 0, 1] } };
          const xferTx = { slot: 11, transaction: { signatures: ['xferSig'], message: { accountKeys: [IDENT, 'Dest1111111111111111111111111111111111111111', '11111111111111111111111111111111'], instructions: [{ programIdIndex: 2 }] } }, meta: { preBalances: [5_678_701_535, 0, 1], postBalances: [3_678_696_535, 2_000_000_000, 1] } };
          if (p.limit === 1) return { data: [voteTx], paginationToken: null };
          return p.paginationToken ? { data: [xferTx], paginationToken: null } : { data: [voteTx], paginationToken: '10:0' };
        }
        throw new Error(`unexpected ${method}`);
      }),
    });
    expect(await rpc.getInflationReward(VOTE, 1054)).toEqual({ amount: 8_460_246_003n, postBalance: 9_460_256_003n, effectiveSlot: 455_760_000 });
    expect(await rpc.getBlockReward(1, IDENT)).toBeNull();
    expect(await rpc.getBlockReward(2, IDENT)).toEqual({ lamports: 3_355_895n, postBalance: 4_133_609_679n });
    expect(await rpc.getFirstTxAtOrAfter(IDENT, 0)).toEqual({ slot: 10, preBalance: 5_678_706_535n });
    const scanned = [];
    for await (const t of rpc.scanAddressTxs(IDENT, 0, 100)) scanned.push(t);
    expect(scanned).toEqual([
      { signature: 'voteSig', slot: 10, isVote: true, delta: -5_000n },
      { signature: 'xferSig', slot: 11, isVote: false, delta: -2_000_005_000n },
    ]);
  });
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-adapters.test.ts` → FAIL (modules missing).

- [ ] **Step 5: Implement `trillium.ts`**

```ts
// backend/src/modules/validators/trillium.ts
import { withFetchTimeout } from '../../lib/fetch-timeout.js';
import { TRILLIUM_BASE_URL } from './constants.js';
import { solToLamports } from './epoch-math.js';

export interface TrilliumRow {
  epoch: number;
  voteAddress: string;
  identityAddress: string;
  blockRewardLamports: bigint;
  /** Trillium reports null vote cost for some older epochs. */
  voteCostLamports: bigint | null;
  mevToValidatorLamports: bigint;
  inflationLamports: bigint;
}

export type TrilliumFetchResult =
  | { kind: 'ok'; rows: TrilliumRow[] }
  | { kind: 'not_found' }
  | { kind: 'unavailable'; error: string };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseTrilliumEpoch(json: unknown): TrilliumRow[] {
  if (!Array.isArray(json)) throw new Error('trillium: expected an array');
  const out: TrilliumRow[] = [];
  for (const r of json) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const vote = o['vote_account_pubkey'];
    const identity = o['identity_pubkey'];
    const epoch = o['epoch'];
    if (typeof vote !== 'string' || typeof identity !== 'string' || typeof epoch !== 'number') continue;
    const voteCost = num(o['vote_cost']);
    out.push({
      epoch,
      voteAddress: vote,
      identityAddress: identity,
      blockRewardLamports: solToLamports(num(o['total_block_rewards_after_burn'])),
      voteCostLamports: voteCost == null ? null : solToLamports(voteCost),
      mevToValidatorLamports: solToLamports(num(o['mev_to_validator'])),
      inflationLamports: solToLamports(num(o['validator_inflation_reward'])),
    });
  }
  return out;
}

export async function fetchTrilliumEpoch(
  epoch: number,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<TrilliumFetchResult> {
  // Whole-epoch files are 8–14 MB; give them room.
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, 120_000);
  try {
    const res = await f(`${opts.baseUrl ?? TRILLIUM_BASE_URL}/validator_rewards/${epoch}`);
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'unavailable', error: `HTTP ${res.status}` };
    return { kind: 'ok', rows: parseTrilliumEpoch(await res.json()) };
  } catch (err) {
    return { kind: 'unavailable', error: err instanceof Error ? err.message : String(err) };
  }
}
```

- [ ] **Step 6: Implement `rpc.ts`**

```ts
// backend/src/modules/validators/rpc.ts
import { recordHeliusCredits } from '../../services/helius-budget.js';
import { VOTE_PROGRAM_ID } from './constants.js';

export interface ScannedTx {
  signature: string;
  slot: number;
  /** True for a plain vote: the only instruction targets the Vote program. */
  isVote: boolean;
  /** Lamport change of the scanned address in this tx (fees included). */
  delta: bigint;
}

export interface ValidatorRpc {
  getEpochInfo(): Promise<{ epoch: number; absoluteSlot: number }>;
  getInflationReward(vote: string, epoch: number): Promise<{ amount: bigint; postBalance: bigint; effectiveSlot: number } | null>;
  getSlotLeaders(startSlot: number, limit: number): Promise<string[]>;
  getBlockReward(slot: number, identity: string): Promise<{ lamports: bigint; postBalance: bigint } | null>;
  getBlockTime(slot: number): Promise<number | null>;
  getFirstTxAtOrAfter(address: string, slot: number): Promise<{ slot: number; preBalance: bigint } | null>;
  scanAddressTxs(address: string, fromSlot: number, toSlot: number): AsyncGenerator<ScannedTx>;
  getSignatures(address: string): Promise<Array<{ signature: string; slot: number }>>;
}

interface GtfaTx {
  slot: number;
  transaction: { signatures: string[]; message: { accountKeys: string[]; instructions: Array<{ programIdIndex: number }> } };
  meta: { preBalances: number[]; postBalances: number[]; loadedAddresses?: { writable?: string[]; readonly?: string[] } } | null;
}

class RpcError extends Error {
  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }
}

function resolveRpcUrl(explicit?: string): string {
  if (explicit) return explicit;
  const env = process.env['HELIUS_RPC_URL'];
  if (env) return env;
  return `https://mainnet.helius-rpc.com/?api-key=${process.env['HELIUS_API_KEY'] ?? ''}`;
}

function keysOf(tx: GtfaTx): string[] {
  return [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
}

function deltaFor(tx: GtfaTx, address: string): { pre: bigint; delta: bigint } | null {
  const i = keysOf(tx).indexOf(address);
  const pre = tx.meta?.preBalances[i];
  const post = tx.meta?.postBalances[i];
  if (i < 0 || pre == null || post == null) return null;
  return { pre: BigInt(pre), delta: BigInt(post) - BigInt(pre) };
}

export function createValidatorRpc(opts: { rpcUrl?: string; fetchImpl?: typeof fetch } = {}): ValidatorRpc {
  const url = resolveRpcUrl(opts.rpcUrl);
  const f = opts.fetchImpl ?? fetch;

  async function call<T>(method: string, params: unknown[], credits = 1): Promise<T> {
    recordHeliusCredits(credits);
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new RpcError(`RPC ${method} HTTP ${res.status}`, undefined);
    const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (json.error) throw new RpcError(`RPC ${method}: ${json.error.message ?? 'error'}`, json.error.code);
    return json.result as T;
  }

  return {
    async getEpochInfo() {
      return call<{ epoch: number; absoluteSlot: number }>('getEpochInfo', []);
    },

    async getInflationReward(vote, epoch) {
      const r = await call<Array<{ amount: number; postBalance: number; effectiveSlot: number } | null>>(
        'getInflationReward',
        [[vote], { epoch }],
      );
      const row = r[0];
      return row ? { amount: BigInt(row.amount), postBalance: BigInt(row.postBalance), effectiveSlot: row.effectiveSlot } : null;
    },

    async getSlotLeaders(startSlot, limit) {
      return call<string[]>('getSlotLeaders', [startSlot, limit]);
    },

    async getBlockReward(slot, identity) {
      try {
        const b = await call<{ rewards?: Array<{ pubkey: string; lamports: number; postBalance: number; rewardType: string | null }> } | null>(
          'getBlock',
          [slot, { transactionDetails: 'none', rewards: true, maxSupportedTransactionVersion: 0, commitment: 'finalized' }],
        );
        const r = b?.rewards?.find((x) => x.pubkey === identity && x.rewardType === 'Fee');
        return r ? { lamports: BigInt(r.lamports), postBalance: BigInt(r.postBalance) } : null;
      } catch (err) {
        // Skipped / unavailable leader slot: no block, no reward, no anchor.
        if (err instanceof RpcError && (err.code === -32007 || err.code === -32009 || /skipped/i.test(err.message))) return null;
        throw err;
      }
    },

    async getBlockTime(slot) {
      try {
        return await call<number | null>('getBlockTime', [slot]);
      } catch {
        return null;
      }
    },

    async getFirstTxAtOrAfter(address, slot) {
      const r = await call<{ data: GtfaTx[] }>(
        'getTransactionsForAddress',
        [address, { transactionDetails: 'full', limit: 1, sortOrder: 'asc', encoding: 'json', maxSupportedTransactionVersion: 0, filters: { slot: { gte: slot } } }],
        10,
      );
      const tx = r.data[0];
      if (!tx) return null;
      const d = deltaFor(tx, address);
      return d ? { slot: tx.slot, preBalance: d.pre } : null;
    },

    async *scanAddressTxs(address, fromSlot, toSlot) {
      let paginationToken: string | null = null;
      do {
        const page: { data: GtfaTx[]; paginationToken: string | null } = await call(
          'getTransactionsForAddress',
          [
            address,
            {
              transactionDetails: 'full',
              limit: 1000,
              sortOrder: 'asc',
              encoding: 'json',
              maxSupportedTransactionVersion: 0,
              filters: { slot: { gte: fromSlot, lte: toSlot } },
              ...(paginationToken ? { paginationToken } : {}),
            },
          ],
          100,
        );
        for (const tx of page.data) {
          const keys = keysOf(tx);
          const ix = tx.transaction.message.instructions;
          const isVote = ix.length === 1 && keys[ix[0]!.programIdIndex] === VOTE_PROGRAM_ID;
          const d = deltaFor(tx, address);
          yield { signature: tx.transaction.signatures[0] ?? '', slot: tx.slot, isVote, delta: d?.delta ?? 0n };
        }
        paginationToken = page.paginationToken;
      } while (paginationToken);
    },

    async getSignatures(address) {
      const r = await call<Array<{ signature: string; slot: number }>>('getSignaturesForAddress', [address, { limit: 1000 }]);
      return r.map((s) => ({ signature: s.signature, slot: s.slot }));
    },
  };
}
```

- [ ] **Step 7: Implement `jito.ts`**

```ts
// backend/src/modules/validators/jito.ts
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/addresses';
import { JITO_TIP_DISTRIBUTION_PROGRAM } from './constants.js';

const enc = getAddressEncoder();

export async function tipDistributionAddress(vote: string, epoch: number): Promise<string> {
  const epochLe = new Uint8Array(8);
  new DataView(epochLe.buffer).setBigUint64(0, BigInt(epoch), true);
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(JITO_TIP_DISTRIBUTION_PROGRAM),
    seeds: ['TIP_DISTRIBUTION_ACCOUNT', enc.encode(address(vote)), epochLe],
  });
  return pda;
}

/** The validator's own claim marker: exactly one signature = its MEV claim (the TDA carries every delegator's claim). */
export async function claimStatusAddress(vote: string, tda: string): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(JITO_TIP_DISTRIBUTION_PROGRAM),
    seeds: ['CLAIM_STATUS', enc.encode(address(vote)), enc.encode(address(tda))],
  });
  return pda;
}
```

- [ ] **Step 8: Run tests → PASS; typecheck → clean**

Run: `npm install` (root, picks up the new dep), then `npm test --workspace=backend -- tests/validator-adapters.test.ts`, `npm run typecheck`.

- [ ] **Step 9: Commit**

```bash
git add backend/package.json backend/package-lock.json package-lock.json backend/src/modules/validators/trillium.ts backend/src/modules/validators/rpc.ts backend/src/modules/validators/jito.ts backend/tests/fixtures/trillium-epoch-sample.json backend/tests/validator-adapters.test.ts
git commit -m "feat(validators): Trillium, validator RPC (GTFA) and Jito PDA adapters"
```

---

### Task 7: Repo + epoch sync loop (inflation, Trillium stats, MEV claims, statuses, cross-reference)

**Files:**
- Create: `backend/src/modules/validators/repo.ts`
- Create: `backend/src/modules/validators/validator-sync.ts`
- Test: `backend/tests/validator-sync.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4, 5, 6.
- Produces (`repo.ts`): `interface ValidatorBundle { validator: Validator; vote: Wallet; identity: Wallet }`, `loadBundle(userId: string, validatorId: string): Promise<ValidatorBundle | null>`, `epochsToProcess(validatorId: string, from: number, to: number): Promise<number[]>`, `getEpochRow(validatorId: string, epoch: number): Promise<ValidatorEpoch | null>`, `saveEpoch(row: typeof validatorEpochs.$inferInsert): Promise<void>`, `ensureEpochStats(epoch: number, fetch: (e: number) => Promise<TrilliumFetchResult>): Promise<'ok' | 'not_found' | 'unavailable'>`, `getEpochStats(vote: string, epoch: number): Promise<TrilliumRow | null>`, `upsertEpochSyntheticRows(walletIds: string[], epoch: number, desired: Array<typeof transfers.$inferInsert>): Promise<number>`, `windowNet(walletId: string, fromSlot: number, toSlot: number): Promise<bigint>`, `crossRefSignatures(userId: string, address: string, excludeWalletIds: string[], targetWalletId: string): Promise<string[]>`, `markBundleSynced(userId: string, walletIds: string[]): Promise<void>`, `resetValidator(validatorId: string): Promise<void>`.
- Produces (`validator-sync.ts`): `interface ValidatorSyncDeps { rpc: ValidatorRpc; fetchTrillium: (epoch: number) => Promise<TrilliumFetchResult>; getTransactionsBatch: (sigs: string[]) => Promise<EnhancedTransaction[]>; solPrice: (timestamps: number[]) => Promise<(ts: number) => number | null> }`, `defaultValidatorSyncDeps(): ValidatorSyncDeps`, `findStartEpoch(rpc: ValidatorRpc, vote: string, lastClosed: number): Promise<number>`, `processEpoch(userId: string, b: ValidatorBundle, epoch: number, ctx: { lastClosed: number; startEpoch: number }, deps: ValidatorSyncDeps): Promise<{ status: ValidatorEpoch['status']; inserted: number }>`, `validatorSync(userId: string, validatorId: string, deps?: ValidatorSyncDeps): Promise<{ inserted: number; total: number }>`. `processEpoch` calls `reconcileEpoch(...)` from Task 8 — in this task it is a stub module returning nothing (created in Task 8; for now `validator-sync.ts` defines the identity/vote steps inline as "skip" and Task 8 replaces them). To keep Task 7 self-contained, implement the vote-side reconciliation here and leave the identity side to Task 8 behind `identityEpoch(...)` which in this task returns `{ kind: 'skipped' }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/validator-sync.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, validatorEpochs, transfers, categoryAssignments, categories, categoryTrees } from '../src/db/schema.js';
import { validatorSync, findStartEpoch, type ValidatorSyncDeps } from '../src/modules/validators/validator-sync.js';
import type { ValidatorRpc } from '../src/modules/validators/rpc.js';

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';

function fakeRpc(current: number, firstEpoch: number): ValidatorRpc {
  return {
    getEpochInfo: async () => ({ epoch: current, absoluteSlot: current * 432_000 + 5 }),
    getInflationReward: async (_v, e) => (e < firstEpoch ? null : { amount: 1_000_000_000n, postBalance: 2_000_000_000n + BigInt(e - firstEpoch) * 1_000_000_000n, effectiveSlot: (e + 1) * 432_000 }),
    getSlotLeaders: async () => [],
    getBlockReward: async () => null,
    getBlockTime: async (slot) => 1_700_000_000 + Math.floor(slot / 2.5),
    getFirstTxAtOrAfter: async () => null,
    scanAddressTxs: async function* () { /* none */ },
    getSignatures: async () => [],
  };
}

function deps(rpc: ValidatorRpc, trillium: ValidatorSyncDeps['fetchTrillium'] = async () => ({ kind: 'not_found' })): ValidatorSyncDeps {
  return { rpc, fetchTrillium: trillium, getTransactionsBatch: async () => [], solPrice: async () => () => 150 };
}

let userId = '';
let validatorId = '';
beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 's@x.io' }).returning();
  userId = u!.id;
  const [v] = await db.insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'Val' }).returning();
  validatorId = v!.id;
  await db.insert(wallets).values([
    { userId, address: VOTE, label: 'Val', kind: 'validator_vote', validatorId },
    { userId, address: IDENT, label: 'Val', kind: 'validator_identity', validatorId },
  ]);
});

describe('validatorSync', () => {
  it('binary-searches the first epoch with an inflation record', async () => {
    expect(await findStartEpoch(fakeRpc(1000, 812), VOTE, 999)).toBe(812);
  });

  it('writes one VALIDATOR_INFLATION row per epoch, dated at effectiveSlot; pre-coverage epochs are terminal partial', async () => {
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const rows = await getDb().select().from(transfers);
    expect(rows.map((r) => r.signature).sort()).toEqual([500, 501, 502].map((e) => `epoch:${e}:VALIDATOR_INFLATION:${VOTE}`));
    expect(rows.every((r) => r.direction === 'in' && r.amountRaw === '1000000000' && r.source === 'validator_epoch')).toBe(true);
    expect(rows.find((r) => r.signature === `epoch:500:VALIDATOR_INFLATION:${VOTE}`)!.slot).toBe(String(501 * 432_000));
    const epochs = await getDb().select().from(validatorEpochs);
    expect(epochs.map((e) => e.status)).toEqual(['partial', 'partial', 'partial']);
  });

  it('retry epochs are re-processed, done epochs are skipped', async () => {
    const trillium = vi.fn<ValidatorSyncDeps['fetchTrillium']>(async () => ({ kind: 'unavailable', error: 'down' }));
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000), trillium));
    let st = await getDb().select().from(validatorEpochs);
    // Last closed epoch (1002) is RPC-sourced, never 'retry'; only Trillium epochs wait.
    expect(st.filter((e) => e.epoch < 1002).map((e) => e.status)).toEqual(['retry', 'retry']);
    expect(st.find((e) => e.epoch === 1002)!.status).not.toBe('retry');
    trillium.mockImplementation(async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 1n, voteCostLamports: 1n, mevToValidatorLamports: 0n, inflationLamports: 1_000_000_000n }] }));
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000), trillium));
    st = await getDb().select().from(validatorEpochs);
    expect(st.every((e) => e.status !== 'retry')).toBe(true);
    const calls = trillium.mock.calls.length;
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000), trillium));
    expect(trillium.mock.calls.length).toBe(calls);
    expect((await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_INFLATION')))).toHaveLength(3);
  });

  it('re-processing keeps synthetic row ids (categories survive)', async () => {
    const db = getDb();
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const [row] = await db.select().from(transfers).where(eq(transfers.signature, `epoch:501:VALIDATOR_INFLATION:${VOTE}`));
    const [tree] = await db.insert(categoryTrees).values({ userId, name: 'T' }).returning();
    const [cat] = await db.insert(categories).values({ treeId: tree!.id, name: 'Income' }).returning();
    await db.insert(categoryAssignments).values({ transferId: row!.id, categoryId: cat!.id });
    await db.update(validatorEpochs).set({ status: 'retry' }).where(eq(validatorEpochs.epoch, 501));
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const [after] = await db.select().from(transfers).where(eq(transfers.signature, `epoch:501:VALIDATOR_INFLATION:${VOTE}`));
    expect(after!.id).toBe(row!.id);
    expect(await db.select().from(categoryAssignments)).toHaveLength(1);
  });
});
```

Before writing the test, check the exact required columns of `categoryTrees` / `categories` / `categoryAssignments` in `backend/src/db/schema.ts` and adjust the three inserts (e.g. add `userId` to `categories` if the schema requires it).

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-sync.test.ts` → FAIL (modules missing).

- [ ] **Step 3: Implement `repo.ts`**

```ts
// backend/src/modules/validators/repo.ts
import { and, eq, gte, inArray, like, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import {
  syncStatus, transfers, validatorEpochStats, validatorEpochs, validators, wallets,
  type Validator, type ValidatorEpoch, type Wallet,
} from '../../db/schema.js';
import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import { SYNTHETIC_SOURCE } from './synthetic-rows.js';
import type { TrilliumFetchResult, TrilliumRow } from './trillium.js';

export interface ValidatorBundle {
  validator: Validator;
  vote: Wallet;
  identity: Wallet;
}

export async function loadBundle(userId: string, validatorId: string): Promise<ValidatorBundle | null> {
  const db = getDb();
  const [validator] = await db.select().from(validators).where(and(eq(validators.id, validatorId), eq(validators.userId, userId)));
  if (!validator) return null;
  const ws = await db.select().from(wallets).where(eq(wallets.validatorId, validatorId));
  const vote = ws.find((w) => w.kind === 'validator_vote');
  const identity = ws.find((w) => w.kind === 'validator_identity');
  return vote && identity ? { validator, vote, identity } : null;
}

/** Epochs in [from, to] that are not terminal yet (missing, retry or error). */
export async function epochsToProcess(validatorId: string, from: number, to: number): Promise<number[]> {
  if (to < from) return [];
  const terminal = await getDb()
    .select({ epoch: validatorEpochs.epoch })
    .from(validatorEpochs)
    .where(and(eq(validatorEpochs.validatorId, validatorId), gte(validatorEpochs.epoch, from), lte(validatorEpochs.epoch, to), inArray(validatorEpochs.status, ['done', 'partial'])));
  const done = new Set(terminal.map((r) => r.epoch));
  const out: number[] = [];
  for (let e = from; e <= to; e++) if (!done.has(e)) out.push(e);
  return out;
}

export async function getEpochRow(validatorId: string, epoch: number): Promise<ValidatorEpoch | null> {
  const [r] = await getDb().select().from(validatorEpochs).where(and(eq(validatorEpochs.validatorId, validatorId), eq(validatorEpochs.epoch, epoch)));
  return r ?? null;
}

export async function saveEpoch(row: typeof validatorEpochs.$inferInsert): Promise<void> {
  const { validatorId: _v, epoch: _e, ...rest } = row;
  await getDb()
    .insert(validatorEpochs)
    .values({ ...row, processedAt: new Date() })
    .onConflictDoUpdate({ target: [validatorEpochs.validatorId, validatorEpochs.epoch], set: { ...rest, processedAt: new Date() } });
}

export async function ensureEpochStats(
  epoch: number,
  fetchEpoch: (e: number) => Promise<TrilliumFetchResult>,
): Promise<'ok' | 'not_found' | 'unavailable'> {
  const db = getDb();
  const [have] = await db.select({ e: validatorEpochStats.epoch }).from(validatorEpochStats).where(eq(validatorEpochStats.epoch, epoch)).limit(1);
  if (have) return 'ok';
  const r = await fetchEpoch(epoch);
  if (r.kind !== 'ok') return r.kind;
  const rows = r.rows.filter((x) => x.epoch === epoch);
  for (let i = 0; i < rows.length; i += 500) {
    await db
      .insert(validatorEpochStats)
      .values(rows.slice(i, i + 500).map((x) => ({
        voteAddress: x.voteAddress, epoch: x.epoch, identityAddress: x.identityAddress,
        blockRewardLamports: x.blockRewardLamports, voteCostLamports: x.voteCostLamports,
        mevToValidatorLamports: x.mevToValidatorLamports, inflationLamports: x.inflationLamports,
      })))
      .onConflictDoNothing();
  }
  return 'ok';
}

export async function getEpochStats(vote: string, epoch: number): Promise<TrilliumRow | null> {
  const [r] = await getDb().select().from(validatorEpochStats).where(and(eq(validatorEpochStats.voteAddress, vote), eq(validatorEpochStats.epoch, epoch)));
  return r
    ? { epoch: r.epoch, voteAddress: r.voteAddress, identityAddress: r.identityAddress, blockRewardLamports: r.blockRewardLamports, voteCostLamports: r.voteCostLamports, mevToValidatorLamports: r.mevToValidatorLamports, inflationLamports: r.inflationLamports }
    : null;
}

/** Diff-upsert one epoch's synthetic rows: same (wallet, signature) updates in place so categories/notes survive. */
export async function upsertEpochSyntheticRows(
  walletIds: string[],
  epoch: number,
  desired: Array<typeof transfers.$inferInsert>,
): Promise<number> {
  const db = getDb();
  const existing = await db
    .select({ id: transfers.id, walletId: transfers.walletId, signature: transfers.signature, amountRaw: transfers.amountRaw, direction: transfers.direction, priceUsd: transfers.priceUsd })
    .from(transfers)
    .where(and(inArray(transfers.walletId, walletIds), eq(transfers.source, SYNTHETIC_SOURCE), like(transfers.signature, `epoch:${epoch}:%`)));
  const key = (w: string, s: string) => `${w}\u0000${s}`;
  const want = new Map(desired.map((r) => [key(r.walletId, r.signature), r] as const));
  for (const ex of existing) {
    const d = want.get(key(ex.walletId, ex.signature));
    if (!d) {
      await db.delete(transfers).where(eq(transfers.id, ex.id));
      continue;
    }
    want.delete(key(ex.walletId, ex.signature));
    if (ex.amountRaw === d.amountRaw && ex.direction === d.direction && ex.priceUsd === (d.priceUsd ?? null)) continue;
    await db
      .update(transfers)
      .set({ amount: d.amount, amountRaw: d.amountRaw, direction: d.direction, fromAddress: d.fromAddress, toAddress: d.toAddress, priceUsd: d.priceUsd ?? null, blockTime: d.blockTime, slot: d.slot ?? null })
      .where(eq(transfers.id, ex.id));
  }
  const fresh = [...want.values()];
  if (fresh.length > 0) await db.insert(transfers).values(fresh);
  return fresh.length;
}

/** Net SOL lamports of non-synthetic rows of one wallet with slot in [fromSlot, toSlot]. */
export async function windowNet(walletId: string, fromSlot: number, toSlot: number): Promise<bigint> {
  const [r] = await getDb()
    .select({
      net: sql<string>`COALESCE(SUM(CASE WHEN ${transfers.direction} = 'in' THEN ${transfers.amountRaw}::numeric ELSE -(${transfers.amountRaw}::numeric) END), 0)::text`,
    })
    .from(transfers)
    .where(and(
      eq(transfers.walletId, walletId),
      eq(transfers.mint, SOL_MINT_NORMALIZED),
      ne(transfers.source, SYNTHETIC_SOURCE),
      gte(transfers.slot, String(fromSlot)),
      lte(transfers.slot, String(toSlot)),
    ));
  return BigInt((r?.net ?? '0').split('.')[0] ?? '0');
}

/** Signatures where another of the user's wallets moved SOL to/from `address`, not yet on the target wallet. */
export async function crossRefSignatures(
  userId: string,
  address: string,
  excludeWalletIds: string[],
  targetWalletId: string,
): Promise<string[]> {
  const db = getDb();
  const already = db.select({ s: transfers.signature }).from(transfers).where(eq(transfers.walletId, targetWalletId));
  const rows = await db
    .selectDistinct({ signature: transfers.signature })
    .from(transfers)
    .where(and(
      eq(transfers.userId, userId),
      notInArray(transfers.walletId, excludeWalletIds),
      or(eq(transfers.fromAddress, address), eq(transfers.toAddress, address)),
      notInArray(transfers.signature, already),
    ));
  return rows.map((r) => r.signature);
}

export async function markBundleSynced(userId: string, walletIds: string[]): Promise<void> {
  const db = getDb();
  const now = new Date();
  for (const walletId of walletIds) {
    await db
      .insert(syncStatus)
      .values({ userId, walletId, status: 'synced', lastSyncedAt: now })
      .onConflictDoUpdate({ target: [syncStatus.userId, syncStatus.walletId], set: { status: 'synced', lastSyncedAt: now, errorMessage: null, updatedAt: now } });
  }
  await db.update(wallets).set({ lastSyncedAt: now }).where(inArray(wallets.id, walletIds));
}

/** Rebuild from scratch: drop epoch state + every transfer of both wallets. */
export async function resetValidator(validatorId: string): Promise<void> {
  const db = getDb();
  const ids = (await db.select({ id: wallets.id }).from(wallets).where(eq(wallets.validatorId, validatorId))).map((w) => w.id);
  await db.delete(validatorEpochs).where(eq(validatorEpochs.validatorId, validatorId));
  if (ids.length > 0) await db.delete(transfers).where(inArray(transfers.walletId, ids));
  await db.update(validators).set({ firstEpoch: null }).where(eq(validators.id, validatorId));
}
```

Note: `transfers.slot` is `numeric`; comparing it with `gte(transfers.slot, String(n))` sends the bound as a string literal that Postgres casts to numeric — numeric comparison, not lexical. Keep it that way (verify by the test in Task 8 whose slots differ in digit count).

- [ ] **Step 4: Implement `validator-sync.ts`**

```ts
// backend/src/modules/validators/validator-sync.ts
import { eq } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { validators, type ValidatorEpoch } from '../../db/schema.js';
import type { EnhancedTransaction } from '../../adapters/helius-types.js';
import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import { prefetchPrices } from '../../adapters/prices.js';
import { assertHeliusBudget, recordHeliusCredits } from '../../services/helius-budget.js';
import { clientLog } from '../../services/activity-log.js';
import { getSyncHeliusClient, ingestEnhancedTransactions } from '../../services/sync.js';
import { INFLATION_FIRST_EPOCH, RECONCILE_TOLERANCE_LAMPORTS, TRILLIUM_FIRST_EPOCH } from './constants.js';
import { absBig, epochStartSlot } from './epoch-math.js';
import { claimStatusAddress, tipDistributionAddress } from './jito.js';
import {
  crossRefSignatures, ensureEpochStats, epochsToProcess, getEpochRow, getEpochStats, loadBundle, markBundleSynced,
  saveEpoch, upsertEpochSyntheticRows, windowNet, type ValidatorBundle,
} from './repo.js';
import { createValidatorRpc, type ValidatorRpc } from './rpc.js';
import { buildSyntheticRow } from './synthetic-rows.js';
import { fetchTrilliumEpoch, type TrilliumFetchResult } from './trillium.js';
import { identityEpoch, type IdentityEpochResult } from './identity-reconcile.js';

export interface ValidatorSyncDeps {
  rpc: ValidatorRpc;
  fetchTrillium: (epoch: number) => Promise<TrilliumFetchResult>;
  getTransactionsBatch: (sigs: string[]) => Promise<EnhancedTransaction[]>;
  /** SOL USD price lookup for the given unix timestamps. */
  solPrice: (timestamps: number[]) => Promise<(ts: number) => number | null>;
}

export function defaultValidatorSyncDeps(): ValidatorSyncDeps {
  return {
    rpc: createValidatorRpc(),
    fetchTrillium: (epoch) => fetchTrilliumEpoch(epoch),
    getTransactionsBatch: async (sigs) => {
      recordHeliusCredits(sigs.length);
      return getSyncHeliusClient().getTransactionsBatch(sigs);
    },
    solPrice: async (timestamps) => {
      const table = await prefetchPrices(timestamps.map((timestamp) => ({ mint: SOL_MINT_NORMALIZED, timestamp })), { bucketSeconds: 300 });
      return (ts) => table.get(SOL_MINT_NORMALIZED, ts);
    },
  };
}

/** First epoch with an inflation record — monotone once the vote account exists. */
export async function findStartEpoch(rpc: ValidatorRpc, vote: string, lastClosed: number): Promise<number> {
  if (!(await rpc.getInflationReward(vote, lastClosed))) return lastClosed;
  let lo = INFLATION_FIRST_EPOCH;
  let hi = lastClosed;
  if (await rpc.getInflationReward(vote, lo)) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await rpc.getInflationReward(vote, mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

async function ingestSigs(userId: string, wallet: ValidatorBundle['vote'], sigs: string[], deps: ValidatorSyncDeps, forceType?: string): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < sigs.length; i += 100) {
    const txs = await deps.getTransactionsBatch(sigs.slice(i, i + 100));
    inserted += (await ingestEnhancedTransactions(userId, wallet, txs, forceType ? { forceType } : {})).inserted;
  }
  return inserted;
}

async function crossReference(userId: string, b: ValidatorBundle, deps: ValidatorSyncDeps): Promise<number> {
  const exclude = [b.vote.id, b.identity.id];
  let inserted = 0;
  for (const w of [b.vote, b.identity]) {
    inserted += await ingestSigs(userId, w, await crossRefSignatures(userId, w.address, exclude, w.id), deps);
  }
  return inserted;
}

export async function processEpoch(
  userId: string,
  b: ValidatorBundle,
  epoch: number,
  ctx: { lastClosed: number; startEpoch: number },
  deps: ValidatorSyncDeps,
): Promise<{ status: ValidatorEpoch['status']; inserted: number }> {
  const vote = b.vote.address;
  let inserted = 0;

  // 1. Inflation for `epoch`, credited at the start of epoch+1 (effectiveSlot).
  const infl = await deps.rpc.getInflationReward(vote, epoch);
  const prev = epoch > ctx.startEpoch ? await getEpochRow(b.validator.id, epoch - 1) : null;

  // 2. Jito MEV: the validator's ClaimStatus PDA carries exactly its own claim tx.
  let mevLamports = 0n;
  const claimSigs = await deps.rpc.getSignatures(await claimStatusAddress(vote, await tipDistributionAddress(vote, epoch)));
  if (claimSigs.length > 0) {
    const txs = await deps.getTransactionsBatch(claimSigs.map((s) => s.signature));
    for (const tx of txs) {
      const acc = tx.accountData?.find((a) => a.account === vote);
      if (acc) mevLamports += BigInt(acc.nativeBalanceChange);
    }
    inserted += (await ingestEnhancedTransactions(userId, b.vote, txs, { forceType: 'MEV_COMMISSION' })).inserted;
  }

  // 3. Trillium stats (block rewards / vote cost) for historical epochs.
  let statsState: 'ok' | 'not_found' | 'unavailable' | 'not_covered' = 'not_covered';
  if (epoch >= TRILLIUM_FIRST_EPOCH) statsState = await ensureEpochStats(epoch, deps.fetchTrillium);
  const stats = statsState === 'ok' ? await getEpochStats(vote, epoch) : null;

  // 4. Identity side (Task 8).
  const ident: IdentityEpochResult = await identityEpoch(userId, b, epoch, { isLastClosed: epoch === ctx.lastClosed, stats }, deps);
  inserted += ident.inserted;

  // 5. Synthetic rows.
  const effectiveSlot = infl?.effectiveSlot ?? epochStartSlot(epoch + 1);
  const voteTime = (await deps.rpc.getBlockTime(effectiveSlot)) ?? Math.floor(Date.now() / 1000);
  const price = await deps.solPrice([voteTime, ident.blockTime ?? voteTime]);
  const common = { userId, blockchain: b.vote.blockchain, epoch };
  const desired = [
    buildSyntheticRow({ ...common, walletId: b.vote.id, walletAddress: vote, type: 'VALIDATOR_INFLATION', lamports: infl?.amount ?? 0n, slot: effectiveSlot, blockTime: new Date(voteTime * 1000), priceUsd: price(voteTime) }),
    ...ident.rows(price),
  ];

  // 6. Vote reconciliation (amendment 8): window (eff(epoch−1), eff(epoch)].
  let voteResidual: bigint | null = null;
  if (infl && prev?.voteBalanceAfter != null && prev.voteEffectiveSlot != null) {
    const realNet = await windowNet(b.vote.id, prev.voteEffectiveSlot + 1, effectiveSlot);
    voteResidual = infl.postBalance - prev.voteBalanceAfter - infl.amount - realNet;
    if (absBig(voteResidual) > RECONCILE_TOLERANCE_LAMPORTS) {
      desired.push(buildSyntheticRow({ ...common, walletId: b.vote.id, walletAddress: vote, type: 'VALIDATOR_UNRECONCILED', lamports: voteResidual, slot: effectiveSlot, blockTime: new Date(voteTime * 1000), priceUsd: price(voteTime) }));
      await clientLog(userId, b.vote.id, { kind: 'validator_epoch_unreconciled', epoch, amountSol: Number(voteResidual) / 1e9 });
    }
  }
  inserted += await upsertEpochSyntheticRows([b.vote.id, b.identity.id], epoch, desired.filter((r): r is NonNullable<typeof r> => r !== null));

  const status: ValidatorEpoch['status'] =
    statsState === 'unavailable' && epoch !== ctx.lastClosed ? 'retry' : ident.complete ? 'done' : 'partial';
  if (status === 'retry') await clientLog(userId, b.vote.id, { kind: 'validator_epoch_retry', epoch });
  await saveEpoch({
    validatorId: b.validator.id,
    epoch,
    status,
    source: epoch === ctx.lastClosed ? 'rpc' : stats ? 'trillium' : 'rpc',
    inflationLamports: infl?.amount ?? null,
    mevLamports: mevLamports > 0n ? mevLamports : stats?.mevToValidatorLamports ?? null,
    blockRewardLamports: ident.blockRewards,
    voteCostLamports: ident.voteFees,
    voteResidualLamports: voteResidual,
    identityResidualLamports: ident.unreconciled,
    voteBalanceAfter: infl?.postBalance ?? null,
    voteEffectiveSlot: infl?.effectiveSlot ?? null,
    identityBalanceStart: ident.balanceStart,
    identityBalanceEnd: ident.balanceEnd,
  });
  return { status, inserted };
}

export async function validatorSync(
  userId: string,
  validatorId: string,
  deps: ValidatorSyncDeps = defaultValidatorSyncDeps(),
): Promise<{ inserted: number; total: number }> {
  const b = await loadBundle(userId, validatorId);
  if (!b) throw new Error(`Validator ${validatorId} not found for user ${userId}`);
  assertHeliusBudget();

  const { epoch: current } = await deps.rpc.getEpochInfo();
  const lastClosed = current - 1;
  let startEpoch = b.validator.firstEpoch;
  if (startEpoch == null) {
    startEpoch = await findStartEpoch(deps.rpc, b.vote.address, lastClosed);
    await getDb().update(validators).set({ firstEpoch: startEpoch }).where(eq(validators.id, validatorId));
  }

  let inserted = await crossReference(userId, b, deps);
  const todo = await epochsToProcess(validatorId, startEpoch, lastClosed);
  let consecutiveErrors = 0;
  for (const epoch of todo) {
    assertHeliusBudget();
    try {
      inserted += (await processEpoch(userId, b, epoch, { lastClosed, startEpoch }, deps)).inserted;
      consecutiveErrors = 0;
    } catch (err) {
      console.error(`[validators] epoch ${epoch} failed for ${validatorId}:`, err);
      await saveEpoch({ validatorId, epoch, status: 'error', source: 'rpc' });
      // RPC is down, not one bad epoch: stop and let the next run resume.
      if (++consecutiveErrors >= 3) break;
    }
  }

  await markBundleSynced(userId, [b.vote.id, b.identity.id]);
  await clientLog(userId, b.vote.id, { kind: 'validator_sync_completed', epochsProcessed: todo.length, newTransfers: inserted });
  return { inserted, total: inserted };
}
```

- [ ] **Step 5: Temporary identity stub so Task 7 compiles**

```ts
// backend/src/modules/validators/identity-reconcile.ts  (replaced in Task 8)
import type { TrilliumRow } from './trillium.js';
import type { ValidatorBundle } from './repo.js';
import type { ValidatorSyncDeps } from './validator-sync.js';
import type { transfers } from '../../db/schema.js';

export interface IdentityEpochResult {
  complete: boolean;
  inserted: number;
  blockRewards: bigint | null;
  voteFees: bigint | null;
  unreconciled: bigint | null;
  balanceStart: bigint | null;
  balanceEnd: bigint | null;
  blockTime: number | null;
  rows: (price: (ts: number) => number | null) => Array<typeof transfers.$inferInsert | null>;
}

export async function identityEpoch(
  _userId: string,
  _b: ValidatorBundle,
  epoch: number,
  ctx: { isLastClosed: boolean; stats: TrilliumRow | null },
  _deps: ValidatorSyncDeps,
): Promise<IdentityEpochResult> {
  return {
    complete: epoch >= 552 && (ctx.stats !== null || ctx.isLastClosed),
    inserted: 0, blockRewards: null, voteFees: null, unreconciled: null, balanceStart: null, balanceEnd: null, blockTime: null,
    rows: () => [],
  };
}
```

- [ ] **Step 6: Activity-log events**

In `backend/src/services/activity-log.ts` extend `LogEvent`:

```ts
  | { kind: 'validator_sync_completed'; epochsProcessed: number; newTransfers: number }
  | { kind: 'validator_epoch_retry'; epoch: number }
  | { kind: 'validator_epoch_unreconciled'; epoch: number; amountSol: number };
```

and add cases to `renderLogEvent`'s switch:

```ts
    case 'validator_sync_completed':
      return { level: 'info', eventKind: event.kind, message: `Validator sync finished — ${event.epochsProcessed} epochs processed, ${event.newTransfers} new rows` };
    case 'validator_epoch_retry':
      return { level: 'warn', eventKind: event.kind, message: `Epoch ${event.epoch}: external validator statistics source unavailable; will retry on next sync` };
    case 'validator_epoch_unreconciled':
      return { level: 'warn', eventKind: event.kind, message: `Epoch ${event.epoch}: ${event.amountSol.toFixed(4)} SOL could not be matched to transactions — use “Find transactions” on that row` };
```

Add the three events to `ALL_EVENTS` in `backend/tests/activity-log-dictionary.test.ts`.

- [ ] **Step 7: Run tests → PASS; typecheck → clean**

Run: `npm test --workspace=backend -- tests/validator-sync.test.ts tests/activity-log-dictionary.test.ts`, `npm run typecheck`.

- [ ] **Step 8: Commit**

```bash
git add backend/src/modules/validators/repo.ts backend/src/modules/validators/validator-sync.ts backend/src/modules/validators/identity-reconcile.ts backend/src/services/activity-log.ts backend/tests/validator-sync.test.ts backend/tests/activity-log-dictionary.test.ts
git commit -m "feat(validators): epoch-cursor sync — inflation, MEV claims, Trillium cache, vote reconciliation"
```

---

### Task 8: Identity reconciliation (Trillium epochs + RPC last-closed epoch)

**Files:**
- Modify (replace stub): `backend/src/modules/validators/identity-reconcile.ts`
- Test: `backend/tests/validator-reconcile.test.ts`

**Interfaces:**
- Consumes: Task 5 (`findJumpIntervals`, `settleVoteCost`, `buildSyntheticRow`), Task 6 (`ValidatorRpc`), Task 7 (`windowNet`, `ValidatorBundle`, `ValidatorSyncDeps`, `ingestEnhancedTransactions` via `ingestSigs` pattern).
- Produces: same `IdentityEpochResult` / `identityEpoch(...)` signature as the stub; plus `rescanWindow(userId: string, wallet: Wallet, fromSlot: number, toSlot: number, deps: ValidatorSyncDeps): Promise<number>` (used by Task 9's Find transactions).

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/validator-reconcile.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, transfers } from '../src/db/schema.js';
import { identityEpoch } from '../src/modules/validators/identity-reconcile.js';
import { loadBundle } from '../src/modules/validators/repo.js';
import type { ValidatorRpc, ScannedTx } from '../src/modules/validators/rpc.js';
import type { ValidatorSyncDeps } from '../src/modules/validators/validator-sync.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
const COLD = 'EG2ziPBR4uc9MzCLxBmnrE7cozKZV8DTvVSxPWXiQ8vh';
const E = 1000;
const S = E * 432_000;

function rpcWith(over: Partial<ValidatorRpc>): ValidatorRpc {
  return {
    getEpochInfo: async () => ({ epoch: E + 1, absoluteSlot: (E + 1) * 432_000 }),
    getInflationReward: async () => null,
    getSlotLeaders: async () => [],
    getBlockReward: async () => null,
    getBlockTime: async () => 1_800_000_000,
    getFirstTxAtOrAfter: async () => null,
    scanAddressTxs: async function* () {},
    getSignatures: async () => [],
    ...over,
  };
}

function withdrawTx(slot: number): EnhancedTransaction {
  return {
    description: '', type: 'TRANSFER', source: 'SYSTEM_PROGRAM', fee: 5000, feePayer: IDENT, signature: 'xferSig', slot, timestamp: 1_800_000_000,
    nativeTransfers: [{ fromUserAccount: IDENT, toUserAccount: COLD, amount: 2_000_000_000 }],
    tokenTransfers: [], accountData: [], transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;
}

let userId = '';
let validatorId = '';
beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'r@x.io' }).returning();
  userId = u!.id;
  const [v] = await db.insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'Val' }).returning();
  validatorId = v!.id;
  await db.insert(wallets).values([
    { userId, address: VOTE, label: 'Val', kind: 'validator_vote', validatorId },
    { userId, address: IDENT, label: 'Val', kind: 'validator_identity', validatorId },
  ]);
});

const price = () => 150;

describe('identityEpoch — Trillium epoch', () => {
  it('reconciled epoch → BLOCK_REWARD + VOTE_FEES absorbing tolerance', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const rpc = rpcWith({ getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot === S ? 10_000_000_000n : 10_000_000_000n + 28_000_000_000n - 2_003_000_000n }) });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const stats = { epoch: E, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 28_000_000_000n, voteCostLamports: 2_000_000_000n, mevToValidatorLamports: 0n, inflationLamports: 0n };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps);
    expect(r.complete).toBe(true);
    expect(r.unreconciled).toBe(0n);
    expect(r.voteFees).toBe(2_003_000_000n);
    const rows = r.rows(price).filter(Boolean);
    expect(rows.map((x) => [x!.type, x!.direction, x!.amountRaw])).toEqual([
      ['BLOCK_REWARD', 'in', '28000000000'],
      ['VOTE_FEES', 'out', '2003000000'],
    ]);
  });

  it('unexplained −2 SOL → VALIDATOR_UNRECONCILED out', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const end = 10_000_000_000n + 28_000_000_000n - 2_000_000_000n - 2_000_000_000n;
    const rpc = rpcWith({ getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot === S ? 10_000_000_000n : end }) });
    const deps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' as const }), getTransactionsBatch: async () => [], solPrice: async () => price };
    const stats = { epoch: E, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 28_000_000_000n, voteCostLamports: 2_000_000_000n, mevToValidatorLamports: 0n, inflationLamports: 0n };
    const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats }, deps);
    expect(r.unreconciled).toBe(-2_000_000_000n);
    expect(r.rows(price).filter(Boolean).map((x) => x!.type)).toContain('VALIDATOR_UNRECONCILED');
  });
});

describe('identityEpoch — RPC last-closed epoch', () => {
  it('scans only the jump interval and ingests the real withdrawal', async () => {
    const b = (await loadBundle(userId, validatorId))!;
    const leaders = new Map<number, string>([[S + 100, IDENT], [S + 300, IDENT]]);
    const scanned: Array<[number, number]> = [];
    const rpc = rpcWith({
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, (_, i) => leaders.get(start + i) ?? 'other'),
      getBlockReward: async (slot) =>
        slot === S + 100 ? { lamports: 3_000_000n, postBalance: 10_002_500_000n }
        : slot === S + 300 ? { lamports: 3_000_000n, postBalance: 8_004_000_000n } : null,
      getFirstTxAtOrAfter: async (_a, slot) => (slot === S ? { slot: S + 1, preBalance: 10_000_000_000n } : { slot: slot + 1, preBalance: 8_004_000_000n }),
      scanAddressTxs: async function* (_a, from, to): AsyncGenerator<ScannedTx> {
        scanned.push([from, to]);
        yield { signature: 'v1', slot: from, isVote: true, delta: -5000n };
        yield { signature: 'xferSig', slot: S + 200, isVote: false, delta: -2_000_005_000n };
      },
    });
    const deps: ValidatorSyncDeps = { rpc, fetchTrillium: async () => ({ kind: 'not_found' }), getTransactionsBatch: async () => [withdrawTx(S + 200)], solPrice: async () => price };
    const r = await identityEpoch(userId, b, E, { isLastClosed: true, stats: null }, deps);
    expect(scanned).toEqual([[S + 101, S + 300]]);
    expect(r.blockRewards).toBe(6_000_000n);
    expect(r.complete).toBe(true);
    const real = await getDb().select().from(transfers);
    expect([...new Set(real.map((t) => t.signature))]).toEqual(['xferSig']);
    expect(r.unreconciled).toBe(0n);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-reconcile.test.ts` → FAIL (stub returns nulls / no rows).

- [ ] **Step 3: Implement `identity-reconcile.ts`**

```ts
// backend/src/modules/validators/identity-reconcile.ts
import type { transfers, Wallet } from '../../db/schema.js';
import { ingestEnhancedTransactions } from '../../services/sync.js';
import { SLOTS_PER_EPOCH, TRILLIUM_FIRST_EPOCH } from './constants.js';
import { epochEndSlot, epochStartSlot } from './epoch-math.js';
import { findJumpIntervals, settleVoteCost, type BalanceAnchor } from './reconcile.js';
import { windowNet, type ValidatorBundle } from './repo.js';
import { buildSyntheticRow } from './synthetic-rows.js';
import type { TrilliumRow } from './trillium.js';
import type { ValidatorSyncDeps } from './validator-sync.js';

export interface IdentityEpochResult {
  /** False = terminal partial (no data source for the identity this epoch). */
  complete: boolean;
  inserted: number;
  blockRewards: bigint | null;
  voteFees: bigint | null;
  unreconciled: bigint | null;
  balanceStart: bigint | null;
  balanceEnd: bigint | null;
  blockTime: number | null;
  rows: (price: (ts: number) => number | null) => Array<typeof transfers.$inferInsert | null>;
}

const EMPTY: IdentityEpochResult = {
  complete: false, inserted: 0, blockRewards: null, voteFees: null, unreconciled: null,
  balanceStart: null, balanceEnd: null, blockTime: null, rows: () => [],
};

const LEADER_PAGE = 5_000;
const BLOCK_CONCURRENCY = 10;

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Scan a slot window, ingest every non-vote tx for `wallet`; returns rows inserted. */
export async function rescanWindow(
  userId: string,
  wallet: Wallet,
  fromSlot: number,
  toSlot: number,
  deps: ValidatorSyncDeps,
): Promise<number> {
  const sigs: string[] = [];
  for await (const t of deps.rpc.scanAddressTxs(wallet.address, fromSlot, toSlot)) {
    if (!t.isVote && t.signature) sigs.push(t.signature);
  }
  let inserted = 0;
  for (let i = 0; i < sigs.length; i += 100) {
    const txs = await deps.getTransactionsBatch(sigs.slice(i, i + 100));
    inserted += (await ingestEnhancedTransactions(userId, wallet, txs)).inserted;
  }
  return inserted;
}

async function leaderAnchors(identity: string, epoch: number, deps: ValidatorSyncDeps): Promise<{ anchors: BalanceAnchor[]; blockRewards: bigint }> {
  const start = epochStartSlot(epoch);
  const end = epochEndSlot(epoch);
  const slots: number[] = [];
  for (let s = start; s <= end; s += LEADER_PAGE) {
    const leaders = await deps.rpc.getSlotLeaders(s, Math.min(LEADER_PAGE, end - s + 1));
    leaders.forEach((l, i) => { if (l === identity) slots.push(s + i); });
  }
  const rewards = await mapLimit(slots, BLOCK_CONCURRENCY, (slot) => deps.rpc.getBlockReward(slot, identity));
  const anchors: BalanceAnchor[] = [];
  let blockRewards = 0n;
  rewards.forEach((r, i) => {
    if (!r) return;
    blockRewards += r.lamports;
    anchors.push({ slot: slots[i]!, balance: r.postBalance, reward: r.lamports });
  });
  return { anchors, blockRewards };
}

export async function identityEpoch(
  userId: string,
  b: ValidatorBundle,
  epoch: number,
  ctx: { isLastClosed: boolean; stats: TrilliumRow | null },
  deps: ValidatorSyncDeps,
): Promise<IdentityEpochResult> {
  const identity = b.identity.address;
  // Amendment 10: before Trillium coverage there is nothing to reconcile against.
  if (!ctx.isLastClosed && (epoch < TRILLIUM_FIRST_EPOCH || !ctx.stats)) return EMPTY;

  const start = epochStartSlot(epoch);
  const next = epochStartSlot(epoch + 1);
  const first = await deps.rpc.getFirstTxAtOrAfter(identity, start);
  const last = await deps.rpc.getFirstTxAtOrAfter(identity, next);
  if (!first || !last) return EMPTY;

  let inserted = 0;
  let blockRewards: bigint;
  let voteCost: bigint | null;
  if (ctx.isLastClosed) {
    const la = await leaderAnchors(identity, epoch, deps);
    blockRewards = la.blockRewards;
    const anchors: BalanceAnchor[] = [
      { slot: first.slot - 1, balance: first.preBalance, reward: 0n },
      ...la.anchors,
      { slot: last.slot - 1, balance: last.preBalance, reward: 0n },
    ];
    for (const j of findJumpIntervals(anchors)) inserted += await rescanWindow(userId, b.identity, j.fromSlot, j.toSlot, deps);
    voteCost = null;
  } else {
    blockRewards = ctx.stats!.blockRewardLamports;
    voteCost = ctx.stats!.voteCostLamports;
  }

  const realNet = await windowNet(b.identity.id, start, next - 1);
  const deltaB = last.preBalance - first.preBalance;
  // Unknown vote cost (RPC epoch / Trillium null): everything unexplained after the scan is vote fees.
  const cost = voteCost ?? blockRewards + realNet - deltaB;
  const residual = voteCost == null ? 0n : deltaB - blockRewards + voteCost - realNet;
  const { voteFees, unreconciled } = settleVoteCost({ voteCost: cost, residual, slotsInEpoch: SLOTS_PER_EPOCH });

  const endSlot = next - 1;
  const blockTime = await deps.rpc.getBlockTime(next);
  const common = { userId, walletId: b.identity.id, walletAddress: identity, blockchain: b.identity.blockchain, epoch, slot: endSlot, blockTime: new Date((blockTime ?? Math.floor(Date.now() / 1000)) * 1000) };
  return {
    complete: true,
    inserted,
    blockRewards,
    voteFees,
    unreconciled,
    balanceStart: first.preBalance,
    balanceEnd: last.preBalance,
    blockTime,
    rows: (price) => {
      const p = blockTime != null ? price(blockTime) : null;
      return [
        buildSyntheticRow({ ...common, type: 'BLOCK_REWARD', lamports: blockRewards, priceUsd: p }),
        buildSyntheticRow({ ...common, type: 'VOTE_FEES', lamports: -voteFees, priceUsd: p }),
        buildSyntheticRow({ ...common, type: 'VALIDATOR_UNRECONCILED', lamports: unreconciled, priceUsd: p }),
      ];
    },
  };
}
```

Check the RPC-epoch test arithmetic: anchors `S+0 (10.000)`, `S+100 (10.0025, r=0.003)`, `S+300 (8.004, r=0.003)`, end `8.004`. Interval S+1..S+100: Δ = 10.0025−0.003−10.000 = −0.0005 SOL ≥ −(100×5000+slack) → fine. Interval S+101..S+300: Δ = 8.004−0.003−10.0025 = −2.0015 SOL → jump → scanned `[S+101, S+300]` ✓. After ingest, `realNet = −2.000000000 SOL` (normalizer emits the 2 SOL native transfer); `cost = 0.006 + (−2.0) − (8.004−10.000) = 0.002 SOL` → vote fees 0.002, unreconciled 0 ✓.

- [ ] **Step 4: Run tests → PASS; rerun Task 7 suite; typecheck**

Run: `npm test --workspace=backend -- tests/validator-reconcile.test.ts tests/validator-sync.test.ts`, `npm run typecheck`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/validators/identity-reconcile.ts backend/tests/validator-reconcile.test.ts
git commit -m "feat(validators): identity reconciliation — Trillium epochs + RPC leader-slot anchors with scoped scans"
```

---

### Task 9: Module wiring — register, create hook, routes, Find-transactions job, timer, tax types, backup

**Files:**
- Create: `backend/src/modules/validators/create.ts`
- Create: `backend/src/modules/validators/routes.ts`
- Create: `backend/src/modules/validators/timer.ts`
- Create: `backend/src/modules/validators/index.ts`
- Modify: `backend/src/index.ts` (pass module; start timer)
- Modify: `backend/src/services/tax-export/events.ts:33-36,69-72` (types + caveat kind)
- Modify: `backend/src/services/tax-export/extract.ts` (unreconciled → caveat, not an event)
- Modify: `backend/src/services/backup.ts` (v4: validators + wallet kind/validatorId)
- Test: `backend/tests/validator-module-routes.test.ts`; extend `backend/tests/backup.test.ts`, `backend/tests/tax-export-events.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3, 7, 8.
- Produces: `registerValidatorModule(app: Express): void` (no-op when `VALIDATORS_ENABLED === 'false'`); `startValidatorEpochTimer(): NodeJS.Timeout | null`; `createValidator: ValidatorImportHook`; routes `GET /api/validators/:id/epochs`, `GET /api/validators/:id/epochs/:epoch/scan-estimate`, `POST /api/validators/:id/epochs/:epoch/scan` (`{ wallet: 'vote' | 'identity' }` → 202), `GET /api/validators/:id/epochs/:epoch/scan?wallet=` (job status).

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/validator-module-routes.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { validators, wallets, validatorEpochs } from '../src/db/schema.js';

const guardMock = vi.fn();
vi.mock('../src/services/wallet-import-guard.js', () => ({ checkWalletEligibility: (...a: unknown[]) => guardMock(...a) }));
vi.mock('../src/services/sync-queue.js', () => ({ enqueueSync: vi.fn(() => ({ queued: true })) }));

const { createApp } = await import('../src/app.js');
const { registerValidatorModule } = await import('../src/modules/validators/index.js');
const { _resetModuleRegistryForTests } = await import('../src/services/module-registry.js');
const { grantEntitlement, revokeEntitlement } = await import('../src/services/entitlements.js');
const { tagForType } = await import('../src/services/tax-export/events.js');

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
let app: ReturnType<typeof createApp>;
let token = '';
let userId = '';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  _resetModuleRegistryForTests();
  app = createApp({ modules: [registerValidatorModule] });
  guardMock.mockReset();
  guardMock.mockResolvedValue({ ok: false, reason: 'validator', validator: { vote: VOTE, identity: IDENT } });
  await setupTestDb();
  const reg = await request(app).post('/api/auth/register').send({ email: 'm@x.io', password: 'secret123', name: 'M' });
  token = reg.body.token;
  userId = reg.body.user.id;
  await grantEntitlement(userId, 'validators', { source: 'admin' });
});

describe('validator module routes', () => {
  it('creates validator + two wallets in one go', async () => {
    const r = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.status).toBe(201);
    expect(r.body.validator.voteAddress).toBe(VOTE);
    expect(r.body.wallets.map((w: { kind: string }) => w.kind).sort()).toEqual(['validator_identity', 'validator_vote']);
  });

  it('409 wallet_exists leaves no partial rows', async () => {
    await getDb().insert(wallets).values({ userId, address: IDENT, label: 'plain' });
    const r = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('wallet_exists');
    expect(await getDb().select().from(validators)).toHaveLength(0);
    expect(await getDb().select().from(wallets)).toHaveLength(1);
  });

  it('epochs readable when frozen; scan requires entitlement', async () => {
    const c = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    const id = c.body.validator.id as string;
    await getDb().insert(validatorEpochs).values({ validatorId: id, epoch: 900, status: 'done', source: 'trillium', identityResidualLamports: -2_000_000_000n });
    await revokeEntitlement(userId, 'validators');
    const e = await request(app).get(`/api/validators/${id}/epochs`).set('Authorization', `Bearer ${token}`);
    expect(e.status).toBe(200);
    expect(e.body[0]).toMatchObject({ epoch: 900, status: 'done', source: 'trillium', identityResidualLamports: '-2000000000' });
    const s = await request(app).post(`/api/validators/${id}/epochs/900/scan`).set('Authorization', `Bearer ${token}`).send({ wallet: 'identity' });
    expect(s.status).toBe(422);
    expect(s.body.error).toBe('validator_requires_plan');
    const est = await request(app).get(`/api/validators/${id}/epochs/900/scan-estimate`).set('Authorization', `Bearer ${token}`);
    expect(est.body).toEqual({ credits: 43_200 });
  });

  it('VALIDATORS_ENABLED=false registers nothing', async () => {
    process.env['VALIDATORS_ENABLED'] = 'false';
    _resetModuleRegistryForTests();
    const off = createApp({ modules: [registerValidatorModule] });
    delete process.env['VALIDATORS_ENABLED'];
    const r = await request(off).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.body.error).toBe('validator_requires_plan');
  });

  it('tax tags for validator types', () => {
    expect(tagForType('VALIDATOR_INFLATION')).toBe('staking_reward');
    expect(tagForType('BLOCK_REWARD')).toBe('staking_reward');
    expect(tagForType('MEV_COMMISSION')).toBe('staking_reward');
    expect(tagForType('VOTE_FEES')).toBe('fee');
    expect(tagForType('VALIDATOR_UNRECONCILED')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/validator-module-routes.test.ts` → FAIL (`index.js` missing).

- [ ] **Step 3: Tax types**

In `backend/src/services/tax-export/events.ts` replace the comment + `INCOME_TYPES` line and extend `FEE_TYPES`:

```ts
// Validator module rows are income; STAKE_REWARD/REWARD stay mapped for future stake-account rewards.
export const INCOME_TYPES = new Set<string>(['STAKE_REWARD', 'REWARD', 'VALIDATOR_INFLATION', 'BLOCK_REWARD', 'MEV_COMMISSION']);

export const FEE_TYPES = new Set<string>(['FEE', 'VOTE_FEES', ...SYSTEM_TX_TYPES]);
```

Add the caveat kind to `CaveatKind` in the same file:

```ts
  | 'fee_exceeds_proceeds' | 'validator_unreconciled';
```

(replace the existing last line `| 'fee_exceeds_proceeds';`). In `backend/src/services/tax-export/extract.ts`, inside `for (const group of groups) {`, right after `const ts = group.ts;`:

```ts
    // An unexplained validator balance move is neither income nor a disposal — never tax it silently.
    if (groupType === 'VALIDATOR_UNRECONCILED') {
      caveats.push({ kind: 'validator_unreconciled', message: 'Unreconciled validator balance change excluded from the export — locate it with “Find transactions” in the ledger.', txHash: signature, date: ts.toISOString() });
      continue;
    }
```

Add to `backend/tests/tax-export-extract.test.ts` a case: one `LedgerRow` with `type: 'VALIDATOR_UNRECONCILED'` → `buildTaxEvents` returns zero events and one caveat of kind `validator_unreconciled` (build the row by copying an existing SOL row fixture in that file and changing `type` and `signature` to `epoch:900:VALIDATOR_UNRECONCILED:ADDR`).

- [ ] **Step 4: `create.ts`**

```ts
// backend/src/modules/validators/create.ts
import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { syncStatus, validators, wallets, type Wallet } from '../../db/schema.js';
import { enqueueSync } from '../../services/sync-queue.js';
import type { ValidatorImportHook } from '../../services/module-registry.js';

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

  const created = await db.transaction(async (tx) => {
    const [v] = await tx.insert(validators).values({ userId, voteAddress: validator.vote, identityAddress: validator.identity, label, color }).returning();
    if (!v) throw new Error('validator insert returned nothing');
    const ws = await tx.insert(wallets).values([
      { userId, address: validator.vote, label, color, kind: 'validator_vote', validatorId: v.id },
      { userId, address: validator.identity, label, color, kind: 'validator_identity', validatorId: v.id },
    ]).returning();
    await tx.insert(syncStatus).values(ws.map((w) => ({ userId, walletId: w.id, status: 'syncing' })));
    return { v, ws };
  });
  const voteWallet = created.ws.find((w) => w.kind === 'validator_vote');
  if (voteWallet) enqueueSync({ userId, walletId: voteWallet.id });
  return { status: 201, body: { validator: created.v, wallets: created.ws.map(publicWallet) } };
};
```

- [ ] **Step 5: `routes.ts` (epochs, estimate, Find-transactions job)**

```ts
// backend/src/modules/validators/routes.ts
import { Router, type Request, type Response } from 'express';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../db/db.js';
import { validatorEpochs } from '../../db/schema.js';
import { isUuid } from '../../lib/validation.js';
import { heavyLimiter } from '../../middleware/rate-limit.js';
import { userHasModule } from '../../services/module-registry.js';
import { FEATURE, FULL_EPOCH_SCAN_CREDITS } from './constants.js';
import { epochStartSlot } from './epoch-math.js';
import { rescanWindow } from './identity-reconcile.js';
import { getEpochRow, loadBundle } from './repo.js';
import { defaultValidatorSyncDeps, processEpoch } from './validator-sync.js';

type JobStatus = { status: 'running' | 'done' | 'error'; inserted?: number; error?: string };
const jobs = new Map<string, JobStatus>();

const router = Router();
router.param('id', (_req, res, next, id) => {
  if (!isUuid(id)) { res.status(400).json({ error: 'Invalid id: expected a UUID' }); return; }
  next();
});

const epochParam = z.coerce.number().int().min(0).max(100_000);
const walletParam = z.object({ wallet: z.enum(['vote', 'identity']) });
const big = (x: bigint | null) => (x == null ? null : x.toString());

// Frozen validators stay readable (spec: lapse = freeze).
router.get('/:id/epochs', async (req: Request, res: Response) => {
  const b = await loadBundle(req.auth!.userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  const rows = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.validatorId, b.validator.id)).orderBy(asc(validatorEpochs.epoch));
  res.json(rows.map((r) => ({
    epoch: r.epoch, status: r.status, source: r.source, processedAt: r.processedAt,
    inflationLamports: big(r.inflationLamports), mevLamports: big(r.mevLamports), blockRewardLamports: big(r.blockRewardLamports),
    voteCostLamports: big(r.voteCostLamports), voteResidualLamports: big(r.voteResidualLamports), identityResidualLamports: big(r.identityResidualLamports),
  })));
});

router.get('/:id/epochs/:epoch/scan-estimate', (_req: Request, res: Response) => {
  res.json({ credits: FULL_EPOCH_SCAN_CREDITS });
});

router.get('/:id/epochs/:epoch/scan', (req: Request, res: Response) => {
  const w = walletParam.safeParse(req.query);
  if (!w.success) { res.status(400).json({ error: 'wallet must be vote|identity' }); return; }
  res.json(jobs.get(`${req.params['id']}:${req.params['epoch']}:${w.data.wallet}`) ?? { status: 'idle' });
});

router.post('/:id/epochs/:epoch/scan', heavyLimiter, async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const epoch = epochParam.parse(req.params['epoch']);
  const { wallet } = walletParam.parse(req.body);
  if (!(await userHasModule(userId, FEATURE))) { res.status(422).json({ error: 'validator_requires_plan' }); return; }
  const b = await loadBundle(userId, req.params['id']!);
  if (!b) { res.status(404).json({ error: 'Validator not found' }); return; }
  const key = `${b.validator.id}:${epoch}:${wallet}`;
  if (jobs.get(key)?.status === 'running') { res.status(202).json({ status: 'running' }); return; }
  jobs.set(key, { status: 'running' });
  res.status(202).json({ status: 'running' });

  void (async () => {
    try {
      const deps = defaultValidatorSyncDeps();
      const target = wallet === 'vote' ? b.vote : b.identity;
      const prev = await getEpochRow(b.validator.id, epoch - 1);
      const here = await getEpochRow(b.validator.id, epoch);
      const from = wallet === 'vote' ? (prev?.voteEffectiveSlot ?? epochStartSlot(epoch)) + 1 : epochStartSlot(epoch);
      const to = wallet === 'vote' ? (here?.voteEffectiveSlot ?? epochStartSlot(epoch + 1)) : epochStartSlot(epoch + 1) - 1;
      const inserted = await rescanWindow(userId, target, from, to, deps);
      const { epoch: current } = await deps.rpc.getEpochInfo();
      await processEpoch(userId, b, epoch, { lastClosed: current - 1, startEpoch: b.validator.firstEpoch ?? epoch }, deps);
      jobs.set(key, { status: 'done', inserted });
    } catch (err) {
      jobs.set(key, { status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

export default router;
```

- [ ] **Step 6: `timer.ts` + `index.ts`**

```ts
// backend/src/modules/validators/timer.ts
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { userEntitlements, validators, wallets } from '../../db/schema.js';
import { enqueueSync } from '../../services/sync-queue.js';
import { FEATURE } from './constants.js';

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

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

// RPC-exact block rewards exist only for the previous epoch; a missed epoch degrades to Trillium.
export function startValidatorEpochTimer(): NodeJS.Timeout {
  const t = setInterval(() => {
    enqueueEntitledValidators().catch((err) => console.error('[validators] timer failed:', err));
  }, CHECK_EVERY_MS);
  t.unref();
  return t;
}
```

```ts
// backend/src/modules/validators/index.ts
import type { Express } from 'express';
import { authMiddleware } from '../../middleware/auth.js';
import { apiLimiter } from '../../middleware/rate-limit.js';
import {
  markModuleEnabled, registerValidatorImportHook, registerWalletKindHandler, type WalletKindHandler,
} from '../../services/module-registry.js';
import { FEATURE } from './constants.js';
import { createValidator } from './create.js';
import { resetValidator } from './repo.js';
import routes from './routes.js';
import { validatorSync } from './validator-sync.js';

export function isValidatorModuleEnabled(): boolean {
  return process.env['VALIDATORS_ENABLED'] !== 'false';
}

const handler: WalletKindHandler = {
  sync: (userId, wallet) => validatorSync(userId, wallet.validatorId!),
  reset: async (_userId, wallet) => resetValidator(wallet.validatorId!),
};

export function registerValidatorModule(app: Express): void {
  if (!isValidatorModuleEnabled()) return;
  markModuleEnabled(FEATURE);
  registerWalletKindHandler('validator_vote', handler);
  registerWalletKindHandler('validator_identity', handler);
  registerValidatorImportHook(createValidator);
  app.use('/api/validators', apiLimiter, authMiddleware, routes);
}

export { startValidatorEpochTimer } from './timer.js';
```

In `backend/src/index.ts`:

```ts
import { registerValidatorModule, isValidatorModuleEnabled, startValidatorEpochTimer } from './modules/validators/index.js';
```

```ts
const app = createApp({ modules: [registerValidatorModule] });
```

and after `prewarmDefiSdks();`:

```ts
if (isValidatorModuleEnabled()) startValidatorEpochTimer();
```

- [ ] **Step 7: Backup v4**

In `backend/src/services/backup.ts`:

```ts
export const BACKUP_VERSION = 4 as const;
```

Extend `walletSchema`:

```ts
  kind: z.enum(['wallet', 'validator_vote', 'validator_identity']).optional(),
  validatorId: z.string().nullable().optional(),
```

Add (next to the other entity schemas):

```ts
const validatorSchema = z.object({
  id: z.string(),
  voteAddress: z.string(),
  identityAddress: z.string(),
  label: z.string(),
  color: z.string(),
  createdAt: z.string(),
});
```

In `backupV1Schema`: `version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),` and `validators: z.array(validatorSchema).max(1000).optional(),`. Import `validators` from `../db/schema.js`.

`collectBackup`: load `db.select().from(validators).where(eq(validators.userId, userId))` in the `Promise.all`, add `kind: w.kind, validatorId: w.validatorId,` to each mapped wallet, and add to the returned object:

```ts
    validators: validatorRows.map((v) => ({
      id: v.id, voteAddress: v.voteAddress, identityAddress: v.identityAddress, label: v.label, color: v.color,
      createdAt: v.createdAt.toISOString(),
    })),
```

`restoreBackup` — inside the transaction, wipe validators first and insert them before wallets with an id map (epochs are deliberately not restored — amendment 12):

```ts
    await tx.delete(validators).where(eq(validators.userId, userId));
```

```ts
    const validatorIdMap = new Map((payload.validators ?? []).map((v) => [v.id, randomUUID()]));
    if ((payload.validators ?? []).length > 0) {
      await tx.insert(validators).values(
        (payload.validators ?? []).map((v) => ({
          id: validatorIdMap.get(v.id)!, userId, voteAddress: v.voteAddress, identityAddress: v.identityAddress,
          label: v.label, color: v.color, createdAt: new Date(v.createdAt),
        })),
      );
    }
```

and in the wallets insert map:

```ts
          kind: w.kind && w.validatorId && validatorIdMap.has(w.validatorId) ? w.kind : 'wallet',
          validatorId: w.validatorId ? validatorIdMap.get(w.validatorId) ?? null : null,
```

Add to `backend/tests/backup.test.ts` a round-trip case: seed a validator + two wallets, `collectBackup` → `restoreBackup` → expect one `validators` row, two wallets with matching new `validatorId`, kinds preserved, and `validator_epochs` empty.

- [ ] **Step 8: Run tests**

Run: `npm test --workspace=backend -- tests/validator-module-routes.test.ts tests/backup.test.ts tests/tax-export-events.test.ts tests/tax-export-extract.test.ts` → PASS.
Run: `npm run typecheck` → clean.

- [ ] **Step 9: Commit**

```bash
git add backend/src/modules/validators/create.ts backend/src/modules/validators/routes.ts backend/src/modules/validators/timer.ts backend/src/modules/validators/index.ts backend/src/index.ts backend/src/services/tax-export/events.ts backend/src/services/tax-export/extract.ts backend/src/services/backup.ts backend/tests/validator-module-routes.test.ts backend/tests/backup.test.ts backend/tests/tax-export-events.test.ts backend/tests/tax-export-extract.test.ts
git commit -m "feat(validators): module registration, create hook, epochs/scan routes, epoch timer, tax + backup"
```

---

### Task 10: Trillium pre-warm CLI

**Files:**
- Create: `backend/src/modules/validators/prewarm-cli.ts`
- Modify: `docs/deployment.md` (one-shot ops step)
- Test: covered by `ensureEpochStats` tests in Task 7; this task adds a dry-run flag test inline below.

**Interfaces:**
- Produces: `prewarmTrillium(from: number, to: number, opts?: { fetchEpoch?: (e: number) => Promise<TrilliumFetchResult>; log?: (s: string) => void }): Promise<{ ok: number; notFound: number; unavailable: number }>`; CLI `node backend/dist/modules/validators/prewarm-cli.js [fromEpoch] [toEpoch]`.

- [ ] **Step 1: Write the failing test** (append to `backend/tests/validator-sync.test.ts`)

```ts
import { prewarmTrillium } from '../src/modules/validators/prewarm-cli.js';

describe('prewarmTrillium', () => {
  it('fills missing epochs once and reports counts', async () => {
    const fetchEpoch = vi.fn<ValidatorSyncDeps['fetchTrillium']>(async (e) =>
      e === 553 ? { kind: 'unavailable', error: 'x' } : { kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 1n, voteCostLamports: 1n, mevToValidatorLamports: 0n, inflationLamports: 1n }] });
    expect(await prewarmTrillium(552, 554, { fetchEpoch, log: () => {} })).toEqual({ ok: 2, notFound: 0, unavailable: 1 });
    expect(await prewarmTrillium(552, 554, { fetchEpoch, log: () => {} })).toEqual({ ok: 2, notFound: 0, unavailable: 1 });
    expect(fetchEpoch).toHaveBeenCalledTimes(4);
  });
});
```

- [ ] **Step 2: Run → FAIL; implement**

```ts
// backend/src/modules/validators/prewarm-cli.ts
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { TRILLIUM_FIRST_EPOCH } from './constants.js';
import { ensureEpochStats } from './repo.js';
import { fetchTrilliumEpoch, type TrilliumFetchResult } from './trillium.js';

export async function prewarmTrillium(
  from: number,
  to: number,
  opts: { fetchEpoch?: (e: number) => Promise<TrilliumFetchResult>; log?: (s: string) => void } = {},
): Promise<{ ok: number; notFound: number; unavailable: number }> {
  const fetchEpoch = opts.fetchEpoch ?? ((e: number) => fetchTrilliumEpoch(e));
  const log = opts.log ?? console.log;
  const out = { ok: 0, notFound: 0, unavailable: 0 };
  for (let e = Math.max(from, TRILLIUM_FIRST_EPOCH); e <= to; e++) {
    const r = await ensureEpochStats(e, fetchEpoch);
    if (r === 'ok') out.ok++;
    else if (r === 'not_found') out.notFound++;
    else out.unavailable++;
    log(`[prewarm] epoch ${e}: ${r}`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const from = Number(process.argv[2] ?? TRILLIUM_FIRST_EPOCH);
  const to = Number(process.argv[3] ?? from);
  prewarmTrillium(from, to)
    .then((r) => { console.log('[prewarm] done', r); process.exit(0); })
    .catch((err) => { console.error('[prewarm] failed', err); process.exit(1); });
}
```

Append to `docs/deployment.md` under an "Ops one-shots" heading:

```md
### Validator module — pre-warm the Trillium cache (once, after first deploy of 0029)

    cd /opt/chainbook/src/backend && sudo -u app node dist/modules/validators/prewarm-cli.js 552 <current_epoch-1>

Downloads ~500 epoch files (8–14 MB each, ~10–20 min) into `validator_epoch_stats`. Idempotent; re-run to fill gaps.
```

- [ ] **Step 3: Run → PASS; typecheck; commit**

```bash
npm test --workspace=backend -- tests/validator-sync.test.ts && npm run typecheck
git add backend/src/modules/validators/prewarm-cli.ts backend/tests/validator-sync.test.ts docs/deployment.md
git commit -m "feat(validators): Trillium cache pre-warm CLI"
```

**Phase B gate:** full `npm test --workspace=backend` → PASS; `VALIDATORS_ENABLED=false npm test --workspace=backend` → PASS (isolation guarantee).

---

## Phase C — Frontend

### Task 11: Core frontend — features, wallet kinds, types, synthetic rows, grouped wallet selects

**Files:**
- Modify: `frontend/src/types/api.ts` (`UserPublic.features`, `Wallet.kind`, `Wallet.validatorId`)
- Modify: `frontend/src/stores/auth.ts` (`refreshMe`, `hasFeature`)
- Modify: `frontend/src/components/layout/AppLayout.vue` (call `refreshMe` on mount)
- Create: `frontend/src/lib/synthetic.ts`
- Create: `frontend/src/lib/wallet-groups.ts`
- Modify: `frontend/src/lib/transfer-types.ts`, `frontend/src/lib/transfer-type-descriptions.ts`
- Modify: `frontend/src/components/transfers/TransferRow.vue` (Epoch chip; hide Explain)
- Modify: `frontend/src/components/transfers/TransferActionsMenu.vue` (hide Solscan tx link for synthetic)
- Modify: `frontend/src/lib/errors.ts` (new 4xx codes)
- Modify: `frontend/src/components/common/WalletMultiSelect.vue` (group validators)
- Modify: `frontend/src/components/transfers/TransferFilters.vue` + `frontend/src/stores/transfers.ts` (validator option → `validatorId` query)
- Test: `frontend/src/lib/wallet-groups.test.ts`, `frontend/src/lib/synthetic.test.ts`, `frontend/src/lib/errors.test.ts`

**Interfaces:**
- Produces: `isSyntheticSignature(sig: string): boolean`, `syntheticEpoch(sig: string): number | null`; `interface WalletGroup { key: string; label: string; color: string; address: string; walletIds: string[]; validatorId: string | null }`, `groupWallets(wallets: Wallet[]): WalletGroup[]`, `VALIDATOR_FILTER_PREFIX = 'validator:'`; auth store `refreshMe(): Promise<void>`, `hasFeature(f: string): boolean`; `getWalletImportErrorMessage` handles `validator_requires_plan` and `wallet_exists`, returns null for `wallet_is_validator` (dialog flow).

- [ ] **Step 1: Write the failing tests**

```ts
// frontend/src/lib/wallet-groups.test.ts
import { describe, it, expect } from 'vitest';
import { groupWallets } from './wallet-groups';
import type { Wallet } from '@/types/api';

const w = (over: Partial<Wallet>): Wallet => ({ id: 'x', address: 'A'.repeat(32), label: 'L', color: 'slate', blockchain: 'solana', lastSyncedAt: null, createdAt: '', internal: true, kind: 'wallet', validatorId: null, ...over });

describe('groupWallets', () => {
  it('folds the two validator wallets into one group keyed by validator', () => {
    const groups = groupWallets([
      w({ id: 'p', label: 'Main' }),
      w({ id: 'v', label: 'Validator', kind: 'validator_vote', validatorId: 'val1', address: 'VOTE' }),
      w({ id: 'i', label: 'Validator', kind: 'validator_identity', validatorId: 'val1', address: 'IDENT' }),
    ]);
    expect(groups.map((g) => [g.key, g.walletIds, g.validatorId])).toEqual([
      ['p', ['p'], null],
      ['validator:val1', ['v', 'i'], 'val1'],
    ]);
    expect(groups[1]!.address).toBe('VOTE');
  });
});
```

```ts
// frontend/src/lib/synthetic.test.ts
import { describe, it, expect } from 'vitest';
import { isSyntheticSignature, syntheticEpoch } from './synthetic';

describe('synthetic signature helpers', () => {
  it('recognises epoch rows and extracts the epoch', () => {
    expect(isSyntheticSignature('epoch:1050:BLOCK_REWARD:6xWL')).toBe(true);
    expect(syntheticEpoch('epoch:1050:BLOCK_REWARD:6xWL')).toBe(1050);
    expect(isSyntheticSignature('5KqWb…')).toBe(false);
    expect(syntheticEpoch('5KqWb…')).toBeNull();
  });
});
```

```ts
// frontend/src/lib/errors.test.ts
import { describe, it, expect } from 'vitest';
import { ApiHttpError } from '@/api/client';
import { getWalletImportErrorMessage } from './errors';

const err = (status: number, body: Record<string, unknown>) => new ApiHttpError('x', status, body as never);

describe('getWalletImportErrorMessage — validators', () => {
  it('plan-gated, exists, and dialog-flow codes', () => {
    expect(getWalletImportErrorMessage(err(422, { error: 'validator_requires_plan' }))).toMatch(/validator/i);
    expect(getWalletImportErrorMessage(err(409, { error: 'wallet_exists' }))).toMatch(/already/i);
    expect(getWalletImportErrorMessage(err(422, { error: 'wallet_is_validator' }))).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests → FAIL**

Run: `npm test --workspace=frontend -- src/lib/wallet-groups.test.ts src/lib/synthetic.test.ts src/lib/errors.test.ts`

- [ ] **Step 3: Types + libs**

`frontend/src/types/api.ts` — add to `UserPublic`: `features?: string[];`; add to `Wallet`:

```ts
  /** 'wallet' for ordinary wallets; validator rows come in vote/identity pairs. */
  kind?: 'wallet' | 'validator_vote' | 'validator_identity';
  validatorId?: string | null;
```

```ts
// frontend/src/lib/synthetic.ts
export function isSyntheticSignature(sig: string): boolean {
  return sig.startsWith('epoch:');
}

export function syntheticEpoch(sig: string): number | null {
  const m = /^epoch:(\d+):/.exec(sig);
  return m ? Number(m[1]) : null;
}
```

```ts
// frontend/src/lib/wallet-groups.ts
import type { Wallet } from '@/types/api';

export const VALIDATOR_FILTER_PREFIX = 'validator:';

export interface WalletGroup {
  key: string;
  label: string;
  color: string;
  /** Representative address (vote account for validators). */
  address: string;
  walletIds: string[];
  validatorId: string | null;
}

/** A validator is one selectable entry over its vote + identity wallets. */
export function groupWallets(wallets: Wallet[]): WalletGroup[] {
  const out: WalletGroup[] = [];
  const byValidator = new Map<string, WalletGroup>();
  for (const w of wallets) {
    if (!w.validatorId) {
      out.push({ key: w.id, label: w.label, color: w.color, address: w.address, walletIds: [w.id], validatorId: null });
      continue;
    }
    const existing = byValidator.get(w.validatorId);
    if (existing) {
      existing.walletIds.push(w.id);
      if (w.kind === 'validator_vote') existing.address = w.address;
      continue;
    }
    const g: WalletGroup = { key: `${VALIDATOR_FILTER_PREFIX}${w.validatorId}`, label: w.label, color: w.color, address: w.address, walletIds: [w.id], validatorId: w.validatorId };
    byValidator.set(w.validatorId, g);
    out.push(g);
  }
  return out;
}
```

`frontend/src/lib/transfer-types.ts` — add to `TRANSFER_TYPE_OPTIONS` (Stake group, after `BOND_WITHDRAW`):

```ts
  { value: 'VALIDATOR_INFLATION', label: 'Validator inflation', group: 'Stake' },
  { value: 'BLOCK_REWARD', label: 'Block rewards', group: 'Stake' },
  { value: 'MEV_COMMISSION', label: 'MEV commission', group: 'Stake' },
  { value: 'VOTE_FEES', label: 'Vote fees', group: 'Stake' },
  { value: 'VALIDATOR_UNRECONCILED', label: 'Unreconciled (validator)', group: 'Stake' },
```

and to `TRANSFER_TYPE_SHORT`:

```ts
  VALIDATOR_INFLATION: 'INFLATION',
  BLOCK_REWARD: 'BLOCK RWD',
  MEV_COMMISSION: 'MEV',
  VOTE_FEES: 'VOTE FEES',
  VALIDATOR_UNRECONCILED: 'UNRECONCILED',
```

`frontend/src/lib/transfer-type-descriptions.ts` — add:

```ts
  VALIDATOR_INFLATION:
    'Validator inflation — the validator’s commission on staking rewards for one epoch, credited to the vote account at the start of the next epoch. One row per epoch.',
  BLOCK_REWARD:
    'Block rewards — transaction fees the validator earned for the blocks it produced as leader during one epoch, credited to the identity account. One row per epoch.',
  MEV_COMMISSION:
    'MEV commission — the validator’s share of Jito tips for one epoch, claimed on-chain into the vote account.',
  VOTE_FEES:
    'Vote fees — what the identity account paid to submit consensus votes during one epoch (hundreds of thousands of vote transactions, summarised as one row).',
  VALIDATOR_UNRECONCILED:
    'Unreconciled — part of this epoch’s balance change could not be matched to rewards, fees or known transfers. Use “Find transactions” to locate the movement; the row disappears once it is found.',
```

`frontend/src/lib/errors.ts` — widen `WalletGuardBody.reason` to `'validator' | 'high_frequency'` and add before the `if (err.status !== 422 || err.body?.error !== 'wallet_ineligible') return null;` line:

```ts
  if (err.status === 409 && err.body?.error === 'wallet_exists') {
    return 'One of this validator’s addresses is already tracked as a regular wallet. Remove it first, then add the validator.';
  }
  if (err.status === 422 && err.body?.error === 'validator_requires_plan') {
    return 'This is a Solana validator account. Validator accounting is a paid module — contact support to enable it.';
  }
  // wallet_is_validator → the caller opens the "Add as validator?" dialog.
  if (err.status === 422 && err.body?.error === 'wallet_is_validator') return null;
```

Remove the now-dead `validator_vote` / `validator_identity` switch cases.

- [ ] **Step 4: Auth store + AppLayout**

In `frontend/src/stores/auth.ts` inside the store, add:

```ts
  /** Refresh the cached user (incl. module features) — login responses don't carry features. */
  async function refreshMe(): Promise<void> {
    if (!token.value) return;
    const res = await api.get<{ user: UserPublic }>('/api/auth/me');
    localStorage.setItem(USER_KEY, JSON.stringify(res.user));
    user.value = res.user;
  }

  function hasFeature(f: string): boolean {
    return user.value?.features?.includes(f) ?? false;
  }
```

and export both from the store's return object. (Use the store's existing token ref name — check the top of the file; import `api` from `@/api/client` if not imported.)

In `frontend/src/components/layout/AppLayout.vue`, inside the existing `onMounted(async () => {` add as the first line:

```ts
  void auth.refreshMe().catch(() => { /* offline / 401 handled by api client */ });
```

- [ ] **Step 5: Ledger row + actions menu**

`frontend/src/components/transfers/TransferRow.vue` — import `{ isSyntheticSignature, syntheticEpoch } from '@/lib/synthetic'`; add `const synthetic = computed(() => isSyntheticSignature(props.transfer.signature));`; append `&& !synthetic.value` to the `showExplain` computed's condition; replace the counterparty element (line with `<WalletAddress :address="counterparty" …/>`) with:

```vue
        <span v-if="synthetic" class="epoch-chip mono">Epoch {{ syntheticEpoch(transfer.signature) }}</span>
        <WalletAddress v-else :address="counterparty" :label="counterpartyLabel" :ring-color="counterpartyRing" :contact="transfer.counterpartyLabelKind === 'contact'" />
```

and to `<style scoped>`:

```css
.epoch-chip {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  font-size: 11px;
  color: var(--color-fg-muted);
}
```

`frontend/src/components/transfers/TransferActionsMenu.vue` — import `isSyntheticSignature`; add `const synthetic = computed(() => isSyntheticSignature(props.transfer.signature));` and add `v-if="!synthetic"` to the element that uses `explorerUrl` (the "View on Solscan" link).

- [ ] **Step 6: Grouped wallet selects**

`frontend/src/components/common/WalletMultiSelect.vue` — import `{ groupWallets, type WalletGroup } from '@/lib/wallet-groups'`; add:

```ts
const groups = computed(() => groupWallets(props.wallets));
const groupSelected = (g: WalletGroup) => isAll.value || g.walletIds.every((id) => selectedSet.value.has(id));

function pickGroup(g: WalletGroup): void {
  const all = props.wallets.map((w) => w.id);
  const set = new Set(isAll.value ? all : (props.modelValue ?? []));
  const on = g.walletIds.every((id) => set.has(id));
  for (const id of g.walletIds) on ? set.delete(id) : set.add(id);
  emit('update:modelValue', set.size === all.length ? null : [...set]);
}
```

In `triggerLabel`, replace the `n === 1` branch and the `of` count with group-aware text:

```ts
  const sel = groups.value.filter((g) => g.walletIds.every((id) => selectedSet.value.has(id)));
  if (sel.length === 0) return 'No wallets';
  if (sel.length === 1) return lc.displayLabel(sel[0]!.label, sel[0]!.address);
  return `${sel.length} of ${groups.value.length}`;
```

(keep the `isAll` early return). In the template change the option loop to iterate groups:

```vue
        <button
          v-for="g in groups"
          :key="g.key"
          class="opt"
          :class="{ active: groupSelected(g) }"
          type="button"
          role="option"
          :aria-selected="groupSelected(g)"
          @click="pickGroup(g)"
        >
          <span class="box" aria-hidden="true">
            <svg v-if="groupSelected(g)" width="11" height="11" viewBox="0 0 12 12" fill="none">
              <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <span class="dot" :style="{ background: colorFor(g.color).fg }"></span>
          <span class="lbl">{{ lc.displayLabel(g.label, g.address) }}<span v-if="g.validatorId" class="vbadge">VALIDATOR</span></span>
          <span class="addr mono">{{ g.address.slice(0, 4) }}…{{ g.address.slice(-4) }}</span>
        </button>
```

Delete the old `pick(id)` function and add the style:

```css
.vbadge { margin-left: 6px; font-size: 9px; letter-spacing: 0.04em; padding: 0 4px; border: 1px solid var(--color-border); border-radius: 4px; color: var(--color-fg-muted); }
```

`frontend/src/components/transfers/TransferFilters.vue` — import `groupWallets`; add `const walletGroups = computed(() => groupWallets(props.wallets));` (rename the `defineProps` call to `const props = defineProps<…>()` if it isn't assigned); in **both** `<select v-model="store.filters.walletId">` blocks replace the option loop with:

```vue
          <option v-for="g in walletGroups" :key="g.key" :value="g.key">
            {{ lc.displayLabel(g.label, g.address) }}{{ g.validatorId ? ' · validator' : '' }}
          </option>
```

(keep whatever label helper the existing option text used — if it is not `lc.displayLabel`, use the existing one). A plain wallet group's `key` is its wallet id, so existing persisted filters keep working.

`frontend/src/stores/transfers.ts` line ~145 — replace `if (f.walletId) query['walletId'] = f.walletId;` with:

```ts
      if (f.walletId.startsWith(VALIDATOR_FILTER_PREFIX)) query['validatorId'] = f.walletId.slice(VALIDATOR_FILTER_PREFIX.length);
      else if (f.walletId) query['walletId'] = f.walletId;
```

(import `VALIDATOR_FILTER_PREFIX` from `@/lib/wallet-groups`).

- [ ] **Step 7: Run tests + typecheck**

Run: `npm test --workspace=frontend` → PASS; `npm run typecheck` → clean.

- [ ] **Step 8: Commit**

```bash
git add frontend/src/types/api.ts frontend/src/stores/auth.ts frontend/src/components/layout/AppLayout.vue frontend/src/lib/synthetic.ts frontend/src/lib/synthetic.test.ts frontend/src/lib/wallet-groups.ts frontend/src/lib/wallet-groups.test.ts frontend/src/lib/transfer-types.ts frontend/src/lib/transfer-type-descriptions.ts frontend/src/components/transfers/TransferRow.vue frontend/src/components/transfers/TransferActionsMenu.vue frontend/src/lib/errors.ts frontend/src/lib/errors.test.ts frontend/src/components/common/WalletMultiSelect.vue frontend/src/components/transfers/TransferFilters.vue frontend/src/stores/transfers.ts
git commit -m "feat(frontend): features in auth, validator types, epoch rows, grouped wallet selects"
```

---

### Task 12: Frontend module UI — add dialog, validator row, Find transactions, attribution, admin toggle

**Files:**
- Create: `frontend/src/modules/validators/api.ts`
- Create: `frontend/src/modules/validators/ValidatorConfirmDialog.vue`
- Create: `frontend/src/modules/validators/ValidatorWalletsSection.vue`
- Create: `frontend/src/modules/validators/FindTransactionsItem.vue`
- Modify: `frontend/src/composables/useWallets.ts` (`createValidator`)
- Modify: `frontend/src/components/config/WalletsTab.vue` (dialog on `wallet_is_validator`; regular table shows only `kind === 'wallet'`; lazy validator section)
- Modify: `frontend/src/components/transfers/TransferActionsMenu.vue` (lazy Find-transactions item)
- Modify: `frontend/src/views/admin/AdminUsersView.vue` (Validators toggle)

**Interfaces:**
- Consumes: Task 9 API, Task 11 store/libs.
- Produces: `useWallets().createValidator(address: string, label: string, color: string): Promise<Wallet[]>`; module api `fetchEpochs(validatorId: string): Promise<EpochRow[]>`, `startScan(validatorId: string, epoch: number, wallet: 'vote' | 'identity'): Promise<void>`, `scanStatus(...)`, `scanEstimate(...)`.

- [ ] **Step 1: `useWallets.createValidator`**

```ts
async function createValidator(address: string, label: string, color: string): Promise<Wallet[]> {
  const labelToSend = await useLabelCrypto().encryptForWrite(label);
  const res = await api.post<{ wallets: Wallet[] }>('/api/wallets', { address, label: labelToSend, color, asValidator: true });
  await useLabelCrypto().primeLabels(res.wallets.map((w) => w.label));
  wallets.value = [...res.wallets, ...wallets.value];
  void useSyncStatus().start();
  return res.wallets;
}
```

Export it from the composable's returned object.

- [ ] **Step 2: Module api**

```ts
// frontend/src/modules/validators/api.ts
import { api } from '@/api/client';

export interface EpochRow {
  epoch: number;
  status: 'done' | 'partial' | 'retry' | 'error';
  source: 'rpc' | 'trillium' | 'mixed';
  inflationLamports: string | null;
  mevLamports: string | null;
  blockRewardLamports: string | null;
  voteCostLamports: string | null;
  voteResidualLamports: string | null;
  identityResidualLamports: string | null;
}

export const fetchEpochs = (validatorId: string) => api.get<EpochRow[]>(`/api/validators/${validatorId}/epochs`);
export const scanEstimate = (validatorId: string, epoch: number) =>
  api.get<{ credits: number }>(`/api/validators/${validatorId}/epochs/${epoch}/scan-estimate`);
export const startScan = (validatorId: string, epoch: number, wallet: 'vote' | 'identity') =>
  api.post<{ status: string }>(`/api/validators/${validatorId}/epochs/${epoch}/scan`, { wallet });
export const scanStatus = (validatorId: string, epoch: number, wallet: 'vote' | 'identity') =>
  api.get<{ status: 'idle' | 'running' | 'done' | 'error'; inserted?: number; error?: string }>(
    `/api/validators/${validatorId}/epochs/${epoch}/scan?wallet=${wallet}`,
  );
```

- [ ] **Step 3: `ValidatorConfirmDialog.vue`**

```vue
<!-- frontend/src/modules/validators/ValidatorConfirmDialog.vue -->
<script setup lang="ts">
defineProps<{ vote: string; identity: string; busy: boolean }>();
const emit = defineEmits<{ (e: 'confirm'): void; (e: 'cancel'): void }>();
</script>

<template>
  <div class="overlay" role="dialog" aria-modal="true" @click.self="emit('cancel')">
    <div class="dialog">
      <h3>Add as a validator?</h3>
      <p>This address belongs to a Solana validator. Chainbook will track both accounts as one validator and book its income per epoch — inflation commission, block rewards, MEV and vote fees — without importing vote transactions.</p>
      <dl class="pair">
        <dt>Vote</dt><dd class="mono">{{ vote }}</dd>
        <dt>Identity</dt><dd class="mono">{{ identity }}</dd>
      </dl>
      <div class="actions">
        <button type="button" class="ghost" :disabled="busy" @click="emit('cancel')">Cancel</button>
        <button type="button" class="primary" :disabled="busy" @click="emit('confirm')">{{ busy ? 'Adding…' : 'Add validator' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: grid; place-items: center; z-index: 60; padding: 16px; }
.dialog { background: var(--color-bg-elev); border: 1px solid var(--color-border); border-radius: 12px; padding: 20px; max-width: 520px; width: 100%; }
h3 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
p { margin: 0 0 12px; font-size: 13px; color: var(--color-fg-muted); }
.pair { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 12px; margin: 0 0 16px; }
.pair dd { margin: 0; word-break: break-all; }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
```

- [ ] **Step 4: WalletsTab integration**

In `frontend/src/components/config/WalletsTab.vue` `<script setup>`:

```ts
import { defineAsyncComponent } from 'vue';
import { ApiHttpError } from '@/api/client';
const ValidatorConfirmDialog = defineAsyncComponent(() => import('@/modules/validators/ValidatorConfirmDialog.vue'));
const ValidatorWalletsSection = defineAsyncComponent(() => import('@/modules/validators/ValidatorWalletsSection.vue'));

const pendingValidator = ref<{ vote: string; identity: string } | null>(null);
const addingValidator = ref(false);
const plainWallets = computed(() => wallets.value.filter((w) => !w.validatorId));
const validatorWallets = computed(() => wallets.value.filter((w) => w.validatorId));
```

(pull `createValidator` from `useWallets()` next to `create`). In `add()`'s `catch`, before computing `formError`:

```ts
    if (err instanceof ApiHttpError && err.status === 422 && err.body?.error === 'wallet_is_validator') {
      pendingValidator.value = (err.body as unknown as { validator: { vote: string; identity: string } }).validator;
      return;
    }
```

Add:

```ts
async function confirmValidator(): Promise<void> {
  addingValidator.value = true;
  try {
    await createValidator(newAddress.value.trim(), newLabel.value.trim(), newColor.value);
    pendingValidator.value = null;
    newAddress.value = '';
    newLabel.value = '';
    newColor.value = 'slate';
  } catch (err) {
    pendingValidator.value = null;
    formError.value = getWalletImportErrorMessage(err) ?? getErrorMessage(err, 'Failed to add validator');
  } finally {
    addingValidator.value = false;
  }
}
```

Template: change the wallet table's row loop `v-for="w in wallets"` (line ~356) to `v-for="w in plainWallets"`; right after `<p v-if="formError" class="error">…</p>` add:

```vue
      <ValidatorConfirmDialog
        v-if="pendingValidator"
        :vote="pendingValidator.vote"
        :identity="pendingValidator.identity"
        :busy="addingValidator"
        @confirm="confirmValidator"
        @cancel="pendingValidator = null"
      />
```

and directly above the wallets table:

```vue
      <ValidatorWalletsSection v-if="validatorWallets.length > 0" :wallets="validatorWallets" />
```

- [ ] **Step 5: `ValidatorWalletsSection.vue`**

```vue
<!-- frontend/src/modules/validators/ValidatorWalletsSection.vue -->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { Wallet } from '@/types/api';
import { useWallets } from '@/composables/useWallets';
import { useAuthStore } from '@/stores/auth';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { groupWallets } from '@/lib/wallet-groups';
import { fetchEpochs, type EpochRow } from './api';

const props = defineProps<{ wallets: Wallet[] }>();
const { syncOne, remove } = useWallets();
const auth = useAuthStore();
const lc = useLabelCrypto();
const entitled = computed(() => auth.hasFeature('validators'));
const groups = computed(() => groupWallets(props.wallets));
const epochs = ref(new Map<string, EpochRow[]>());

function roleOf(id: string): string {
  return props.wallets.find((w) => w.id === id)?.kind === 'validator_vote' ? 'vote' : 'identity';
}
function addressOf(id: string): string {
  return props.wallets.find((w) => w.id === id)?.address ?? '';
}
function progress(validatorId: string): string {
  const rows = epochs.value.get(validatorId) ?? [];
  if (rows.length === 0) return 'No epochs yet';
  const partial = rows.filter((r) => r.status === 'partial').length;
  const pending = rows.filter((r) => r.status === 'retry' || r.status === 'error').length;
  return `Epochs ${rows[0]!.epoch}–${rows[rows.length - 1]!.epoch}${partial ? `, ${partial} partial` : ''}${pending ? `, ${pending} pending` : ''}`;
}

onMounted(async () => {
  for (const g of groups.value) {
    if (!g.validatorId) continue;
    try { epochs.value.set(g.validatorId, await fetchEpochs(g.validatorId)); } catch { /* advisory */ }
  }
  epochs.value = new Map(epochs.value);
});

async function onDelete(walletId: string): Promise<void> {
  if (!window.confirm('Remove this validator and all its booked epochs?')) return;
  await remove(walletId);
}
</script>

<template>
  <section class="validators">
    <div v-for="g in groups" :key="g.key" class="vrow">
      <div class="head">
        <span class="name">{{ lc.displayLabel(g.label, g.address) }}</span>
        <span class="badge">VALIDATOR</span>
        <span v-if="!entitled" class="frozen" title="Validator accounting is not active on your plan. Data stays visible; syncing is paused.">Paused</span>
      </div>
      <dl class="addrs">
        <template v-for="id in g.walletIds" :key="id">
          <dt>{{ roleOf(id) }}</dt>
          <dd class="mono">{{ addressOf(id) }}</dd>
        </template>
      </dl>
      <div class="meta">{{ g.validatorId ? progress(g.validatorId) : '' }}</div>
      <div class="actions">
        <button type="button" class="ghost" :disabled="!entitled" @click="syncOne(g.walletIds[0]!)">Sync</button>
        <button type="button" class="ghost danger" @click="onDelete(g.walletIds[0]!)">Remove</button>
      </div>
      <p class="attribution">Historical block rewards and vote costs: <a href="https://trillium.so" target="_blank" rel="noopener">Trillium</a> (CC BY 4.0).</p>
    </div>
  </section>
</template>

<style scoped>
.validators { display: grid; gap: 10px; margin-bottom: 16px; }
.vrow { border: 1px solid var(--color-border); border-radius: 10px; padding: 12px 14px; background: var(--color-bg-elev); }
.head { display: flex; align-items: center; gap: 8px; }
.name { font-weight: 600; }
.badge, .frozen { font-size: 10px; letter-spacing: 0.04em; padding: 1px 6px; border: 1px solid var(--color-border); border-radius: 4px; color: var(--color-fg-muted); }
.addrs { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; margin: 8px 0; font-size: 12px; }
.addrs dt { text-transform: capitalize; color: var(--color-fg-muted); }
.addrs dd { margin: 0; word-break: break-all; }
.meta { font-size: 12px; color: var(--color-fg-muted); }
.actions { display: flex; gap: 8px; margin-top: 8px; }
.attribution { margin: 8px 0 0; font-size: 11px; color: var(--color-fg-muted); }
</style>
```

The `window.confirm` here is a deliberate exception only if the existing WalletsTab delete also uses native confirm; if WalletsTab uses a custom modal for delete, reuse that modal pattern instead (docs/context.md: irreversible actions use custom modals where the app already does).

- [ ] **Step 6: Find transactions + attribution tooltip in the actions menu**

```vue
<!-- frontend/src/modules/validators/FindTransactionsItem.vue -->
<script setup lang="ts">
import { ref } from 'vue';
import type { Transfer } from '@/types/api';
import { syntheticEpoch } from '@/lib/synthetic';
import { scanEstimate, scanStatus, startScan } from './api';
import { useWallets } from '@/composables/useWallets';

const props = defineProps<{ transfer: Transfer }>();
const { wallets } = useWallets();
const state = ref<'idle' | 'running' | 'done' | 'error'>('idle');
const message = ref('');

async function run(): Promise<void> {
  const epoch = syntheticEpoch(props.transfer.signature);
  const w = wallets.value.find((x) => x.id === props.transfer.walletId);
  if (epoch == null || !w?.validatorId) return;
  const which = w.kind === 'validator_vote' ? 'vote' : 'identity';
  const { credits } = await scanEstimate(w.validatorId, epoch);
  if (!window.confirm(`Scan every transaction of epoch ${epoch} (~${credits.toLocaleString()} data-provider credits, a few minutes)?`)) return;
  state.value = 'running';
  await startScan(w.validatorId, epoch, which);
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const s = await scanStatus(w.validatorId, epoch, which);
    if (s.status === 'done') { state.value = 'done'; message.value = `${s.inserted ?? 0} transactions found — refresh the ledger`; return; }
    if (s.status === 'error') { state.value = 'error'; message.value = s.error ?? 'Scan failed'; return; }
  }
}
</script>

<template>
  <button type="button" class="item" :disabled="state === 'running'" @click="run">
    {{ state === 'running' ? 'Scanning…' : state === 'done' || state === 'error' ? message : 'Find transactions' }}
  </button>
</template>
```

Check the field name for the transfer's wallet id on the frontend `Transfer` type (`walletId` per backend `transfers.ts:735`); adjust if different. In `TransferActionsMenu.vue`:

```ts
import { defineAsyncComponent } from 'vue';
import { useAuthStore } from '@/stores/auth';
const FindTransactionsItem = defineAsyncComponent(() => import('@/modules/validators/FindTransactionsItem.vue'));
const auth = useAuthStore();
const showFind = computed(() => props.transfer.type === 'VALIDATOR_UNRECONCILED' && auth.hasFeature('validators'));
```

and inside the menu list add `<FindTransactionsItem v-if="showFind" :transfer="transfer" />`, styled with the same class as sibling menu items. In `TransferRow.vue` add a `title` on the epoch chip: `:title="transfer.source === 'validator_epoch' ? 'Per-epoch validator row. Historical epochs use data from Trillium (CC BY 4.0).' : undefined"` (check the `Transfer` type exposes `source`; if not, use the generic "Per-epoch validator row" title).

- [ ] **Step 7: Admin toggle**

In `frontend/src/views/admin/AdminUsersView.vue`: add `features: string[];` to `AdminUser`; add a `<th>Validators</th>` header and a cell per user:

```vue
          <td><input type="checkbox" :checked="u.features.includes('validators')" @change="toggleValidators(u, ($event.target as HTMLInputElement).checked)" /></td>
```

and the function:

```ts
async function toggleValidators(u: AdminUser, on: boolean): Promise<void> {
  const token = localStorage.getItem(ADMIN_TOKEN_KEY);
  const res = await fetch(
    on ? `/api/admin/users/${u.id}/entitlements` : `/api/admin/users/${u.id}/entitlements/validators`,
    {
      method: on ? 'POST' : 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(on ? { body: JSON.stringify({ feature: 'validators' }) } : {}),
    },
  );
  if (res.ok) u.features = on ? [...u.features, 'validators'] : u.features.filter((f) => f !== 'validators');
  else error.value = `Failed to update entitlement (HTTP ${res.status})`;
}
```

Bump `colspan="5"` on the empty/detail rows to `6`.

- [ ] **Step 8: Verify in the running app**

Run `npm run dev`. As an admin, enable Validators for the dev user; log in as that user; Settings → Wallets → add `BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x` → confirm dialog shows vote + identity → Add → validator section appears, sync runs. Transfers: filter by the validator → epoch rows with "Epoch N" chips, no Solscan link on them. Toggle the entitlement off in admin → reload → section shows "Paused", Sync disabled, rows still visible. Check at 390px width that the dialog and section fit without horizontal scroll.

- [ ] **Step 9: Typecheck, tests, commit**

```bash
npm run typecheck && npm test --workspace=frontend
git add frontend/src/modules/validators frontend/src/composables/useWallets.ts frontend/src/components/config/WalletsTab.vue frontend/src/components/transfers/TransferActionsMenu.vue frontend/src/components/transfers/TransferRow.vue frontend/src/views/admin/AdminUsersView.vue
git commit -m "feat(frontend): validator module UI — add dialog, validator section, Find transactions, admin toggle"
```

---

### Task 13: Live test, docs, task log

**Files:**
- Modify: `backend/tests/live.test.ts` (opt-in validator checks)
- Modify: `docs/journal.md` (new entry on top), `docs/business-logic.md` (validator section), `docs/context.md` (architecture bullets for the module + entitlements), `TASK_DONE.md` (entry on top)

- [ ] **Step 1: Live test (opt-in, same gate as the existing live suite)**

Add inside the existing live `describe` (it is skipped unless the suite's live env flag is set — reuse that exact guard):

```ts
  it('validator: inflation, Trillium and Jito claim agree for epoch 1050', async () => {
    const { createValidatorRpc } = await import('../src/modules/validators/rpc.js');
    const { fetchTrilliumEpoch } = await import('../src/modules/validators/trillium.js');
    const { tipDistributionAddress, claimStatusAddress } = await import('../src/modules/validators/jito.js');
    const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
    const rpc = createValidatorRpc();
    const infl = await rpc.getInflationReward(VOTE, 1054);
    expect(infl?.amount).toBe(8_460_246_003n);
    const t = await fetchTrilliumEpoch(1050);
    expect(t.kind).toBe('ok');
    const sigs = await rpc.getSignatures(await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1050)));
    expect(sigs).toHaveLength(1);
  }, 180_000);
```

- [ ] **Step 2: Docs**

- `docs/journal.md` (top): date 2026-10-12, "Validator accounts module": epoch-cursor sync, no vote-tx paging, Trillium cache, ClaimStatus PDA for MEV, reconciliation windows, entitlements + freeze, `createApp({ modules })`.
- `docs/business-logic.md`: new "Validator accounts" section — the five row types and their meaning, epoch dating rule, unreconciled + Find transactions, MEV booked only on the real claim, pre-552 identity gap, freeze on lapse.
- `docs/context.md` Architecture: add `modules/validators/` bullet (files + responsibilities), `services/entitlements.ts` + `module-registry.ts`, env `VALIDATORS_ENABLED` row in the Environment table, and a don't-do: "Never let core import `modules/**` — wire through `module-registry` hooks; tests rely on `createApp()` being core-only."
- `TASK_DONE.md` (top): `## [2026-10-12] Validator accounts module — <first>…<last commit>` + one paragraph.

- [ ] **Step 3: Full verification**

```bash
npm run typecheck
npm test --workspace=backend
VALIDATORS_ENABLED=false npm test --workspace=backend
npm test --workspace=frontend
npm run build
```

All must pass. Then show `git log --oneline origin/master..HEAD` to the user — **do not push** until they say so.

- [ ] **Step 4: Commit**

```bash
git add backend/tests/live.test.ts docs/journal.md docs/business-logic.md docs/context.md TASK_DONE.md
git commit -m "docs(validators): journal, business logic, docs/context.md module notes; live check"
```
