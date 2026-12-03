/**
 * Single source of truth for the Chainbook database schema.
 *
 * Mirrors backend/src/db/migrations/001_initial_schema.sql + 002_auth_identities.sql
 * one-to-one. From C6 onwards, migrations are generated from this file by
 * `drizzle-kit generate` and the .sql migration files are removed.
 *
 * Naming: the columns keep their snake_case names in PostgreSQL (matching what
 * the existing data already has) but expose camelCase names to TypeScript.
 */
import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  bigint,
  numeric,
  jsonb,
  timestamp,
  index,
  unique,
  primaryKey,
  check,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const uuidV4 = sql`uuid_generate_v4()`;
const now = sql`NOW()`;

// ─── USERS ──────────────────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: uuid('id').primaryKey().default(uuidV4),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash'),
  // True only when ownership of `email` was proven (a verified OAuth/wallet
  // login). Email+password registration does NOT prove the address, so it
  // stays false — auto-link-by-email only merges into a verified account.
  emailVerified: boolean('email_verified').notNull().default(false),
  // Bumped on credential changes (password/email) to invalidate previously
  // issued JWTs: the token carries this value and the auth middleware rejects
  // tokens whose version is stale.
  tokenVersion: integer('token_version').notNull().default(0),
  // Opt-in flag: when true the server treats wallets.label / contacts.label as
  // opaque ciphertext (client-side E2EE). The wrapped DEK + KDF material lives
  // in user_label_encryption; the DEK itself never reaches the server.
  labelsEncrypted: boolean('labels_encrypted').notNull().default(false),
  name: text('name').notNull().default(''),
  language: text('language').notNull().default('en'),
  country: text('country'),
  timezone: text('timezone'),
  timeFormat: text('time_format'),
  avatarUrl: text('avatar_url'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
});

// ─── AUTH IDENTITIES ────────────────────────────────────────────────────────

export const authIdentities = pgTable(
  'auth_identities',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    providerCheck: check(
      'auth_identities_provider_check',
      sql`${t.provider} IN ('email', 'google', 'wallet', 'github', 'apple')`,
    ),
    providerSubjectUq: unique('auth_identities_provider_subject_key').on(t.provider, t.subject),
    userIdx: index('idx_auth_identities_user').on(t.userId),
  }),
);

// ─── USER LABEL ENCRYPTION ──────────────────────────────────────────────────
//
// Per-user wrapped data-encryption-key (DEK) + KDF material for opt-in
// client-side label encryption. The DEK is wrapped twice: once under a key
// derived from the user's passphrase, once under a key derived from a recovery
// code. The server stores only ciphertext + salts + KDF params + a verifier;
// it can never recover the plaintext DEK.

export const userLabelEncryption = pgTable('user_label_encryption', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  dekWrappedPass: text('dek_wrapped_pass').notNull(),
  dekWrappedRecovery: text('dek_wrapped_recovery').notNull(),
  kdfSaltPass: text('kdf_salt_pass').notNull(),
  kdfSaltRecovery: text('kdf_salt_recovery').notNull(),
  kdfParams: jsonb('kdf_params').notNull(),
  verifier: text('verifier').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
});

// ─── WALLETS ────────────────────────────────────────────────────────────────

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

export const wallets = pgTable(
  'wallets',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    address: text('address').notNull(),
    label: text('label').notNull(),
    /** One of 20 predefined Tailwind-ish colour names (see WALLET_COLORS in shared/colors). */
    color: text('color').notNull().default('slate'),
    blockchain: text('blockchain').notNull().default('solana'),
    internal: boolean('internal').notNull().default(true),
    kind: text('kind').notNull().default('wallet'),
    validatorId: uuid('validator_id').references(() => validators.id, { onDelete: 'cascade' }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    userAddrChainUq: unique('wallets_user_address_blockchain_key').on(
      t.userId,
      t.address,
      t.blockchain,
    ),
    userIdx: index('idx_wallets_user').on(t.userId),
    kindCheck: check(
      'wallets_kind_check',
      sql`(${t.kind} = 'wallet' AND ${t.validatorId} IS NULL) OR (${t.kind} IN ('validator_vote', 'validator_identity') AND ${t.validatorId} IS NOT NULL)`,
    ),
    validatorIdx: index('idx_wallets_validator').on(t.validatorId),
  }),
);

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
    sourceCheck: check('validator_epochs_source_check', sql`${t.source} IN ('rpc', 'trillium', 'svt', 'mixed')`),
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
    source: text('source').notNull().default('trillium'),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.voteAddress, t.epoch], name: 'validator_epoch_stats_pkey' }),
    epochIdx: index('idx_validator_epoch_stats_epoch').on(t.epoch),
  }),
);

// ─── TOKEN METADATA ─────────────────────────────────────────────────────────

export const tokenMetadata = pgTable(
  'token_metadata',
  {
    mint: text('mint').notNull(),
    blockchain: text('blockchain').notNull().default('solana'),
    symbol: text('symbol'),
    decimals: integer('decimals'),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.mint, t.blockchain], name: 'token_metadata_pkey' }),
  }),
);

// ─── PRICE HISTORY ──────────────────────────────────────────────────────────
//
// Persistent cache of USD prices keyed by (mint, bucket_ts). Shared across
// all users — the first sync that touches SOL@bucket warms the cache for
// every subsequent sync. Critical at SaaS scale: top-50 mints cover ~99% of
// query volume, hit-rate climbs to >95% within hours of activity.
//
// `bucket_ts` is the 5-minute bucket start in unix seconds (same bucketing
// `prefetchPrices` uses). `source` is informational (which provider gave us
// this price — currently 'defillama-historical' or 'defillama-current') for
// future fallback diagnostics.

export const priceHistory = pgTable(
  'price_history',
  {
    mint: text('mint').notNull(),
    bucketTs: integer('bucket_ts').notNull(),
    price: numeric('price').notNull(),
    source: text('source').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.mint, t.bucketTs], name: 'price_history_pkey' }),
    fetchedAtIdx: index('idx_price_history_fetched_at').on(t.fetchedAt),
  }),
);

// Persistent negative-cache for (mint, bucket) pairs that ALL price providers
// (DefiLlama + CoinGecko) came back empty for — genuine no-data, not a rate-limit.
// Lets a repeat "Pull all" skip re-hitting the providers for permanently-dead
// mem/airdrop mints. TTL'd on fetched_at so a mint that later gets indexed is
// retried. Global (not per-user): "no price for this mint at this time" is
// user-agnostic. Kept separate from price_history so it never interacts with the
// real-price PK/upsert path. (PRICE-001)
export const priceMisses = pgTable(
  'price_misses',
  {
    mint: text('mint').notNull(),
    bucketTs: integer('bucket_ts').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.mint, t.bucketTs], name: 'price_misses_pkey' }),
    fetchedAtIdx: index('idx_price_misses_fetched_at').on(t.fetchedAt),
  }),
);

// ─── TRANSFERS ──────────────────────────────────────────────────────────────

export const transfers = pgTable(
  'transfers',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    blockTime: timestamp('block_time', { withTimezone: true }).notNull(),
    direction: text('direction').notNull(),
    fromAddress: text('from_address').notNull(),
    toAddress: text('to_address').notNull(),
    mint: text('mint').notNull(),
    symbol: text('symbol'),
    amount: numeric('amount').notNull(),
    amountRaw: text('amount_raw').notNull(),
    decimals: integer('decimals').notNull().default(0),
    type: text('type').notNull().default('TRANSFER'),
    priceUsd: numeric('price_usd'),
    visible: boolean('visible').notNull().default(true),
    isManual: boolean('is_manual').notNull().default(false),
    /** Address-poisoning / dust spam suspicion. Computed at sync time. */
    isSpam: boolean('is_spam').notNull().default(false),
    /** Free-form reason for is_spam=true (e.g. "lookalike of <addr>"). */
    spamReason: text('spam_reason'),
    /**
     * Rent overhead from stake-program operations. Stake accounts on Solana
     * carry a fixed rent-exempt minimum (~0.00228288 SOL). Native unstake /
     * deactivate / withdraw txs surface this rent as a tiny SOL movement
     * even though no real value changes hands. We mark such legs so the UI
     * can dim them and (optionally) hide them from the main ledger.
     */
    isRentOverhead: boolean('is_rent_overhead').notNull().default(false),
    /**
     * User-defined block: this counterparty is on the blocklist (contacts
     * with is_blocked=true). Recomputed at sync time and on block-list
     * changes, just like is_spam — but represents a deliberate choice, not
     * a heuristic.
     */
    isBlocked: boolean('is_blocked').notNull().default(false),
    /**
     * Free-form note attached by the user (max 500 chars, enforced at the
     * route level). Surfaces as a small icon on the row + dialog to edit;
     * also searchable via the `search` filter. Null = no note set.
     */
    note: text('note'),
    blockchain: text('blockchain').notNull().default('solana'),
    source: text('source').notNull().default('helius'),
    /**
     * On-chain source of this leg as reported by Helius (`JUPITER`,
     * `RAYDIUM`, `PUMPFUN`, `MAGIC_EDEN`, `SYSTEM_PROGRAM`, ...). Used to
     * surface a friendly counterparty label when neither the user's
     * Address Book nor the curated known-addresses table has an entry for
     * the raw counterparty PDA.
     */
    txSource: text('tx_source'),
    /**
     * Confirmed slot, lifted out of raw_data so the dashboard's per-bucket
     * epoch range (MIN/MAX slot) doesn't have to detoast the JSONB blob on
     * every timeseries query. Backfilled from raw_data->>'slot'; NULL for
     * manual entries or rows with no slot field.
     */
    slot: numeric('slot'),
    /**
     * Accounting epoch set by the validators module: the epoch a synthetic row describes, or the tip-distribution
     * epoch a Jito MEV claim pays for (the claim tx itself lands one or more epochs later). NULL for every other row;
     * the transfers API falls back to the slot's epoch.
     */
    epoch: integer('epoch'),
    /**
     * The ORIGINAL Helius tx.type (before our resolveTransferType promotion).
     * `type` above is the resolved/promoted value; this preserves what Helius
     * reported so recomputeSwapTypesForUser can demote a SWAP back to it
     * without detoasting raw_data->>'type'. Backfilled from raw_data->>'type'.
     */
    txType: text('tx_type'),
    rawData: jsonb('raw_data'),
    syncedAt: timestamp('synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    directionCheck: check('transfers_direction_check', sql`${t.direction} IN ('in', 'out')`),
    dedupUq: unique('transfers_dedup_key').on(
      t.signature,
      t.walletId,
      t.mint,
      t.direction,
      t.fromAddress,
      t.toAddress,
      t.amountRaw,
    ),
    // Hottest query: the Transfers list filters by user_id and sorts by
    // block_time DESC. A single composite index lets Postgres satisfy both
    // without re-sorting the whole per-user ledger on every page. Covers the
    // wallet-filtered variant too via the (user_id, wallet_id, …) prefix.
    userBlockTimeIdx: index('idx_transfers_user_blocktime').on(
      t.userId,
      t.blockTime.desc(),
    ),
    userWalletBlockTimeIdx: index('idx_transfers_user_wallet_blocktime').on(
      t.userId,
      t.walletId,
      t.blockTime.desc(),
    ),
    walletIdx: index('idx_transfers_wallet').on(t.walletId),
    mintIdx: index('idx_transfers_mint').on(t.mint),
    typeIdx: index('idx_transfers_type').on(t.type),
    fromIdx: index('idx_transfers_from').on(t.fromAddress),
    toIdx: index('idx_transfers_to').on(t.toAddress),
  }),
);

// ─── CONTACTS ───────────────────────────────────────────────────────────────

export const contacts = pgTable(
  'contacts',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Primary address — the one we created the contact with. Stays
     *  UNIQUE per user. Additional addresses live in `contact_addresses`. */
    address: text('address').notNull(),
    label: text('label').notNull().default(''),
    note: text('note'),
    internal: boolean('internal').notNull().default(false),
    isSuspicious: boolean('is_suspicious').notNull().default(false),
    /** Hard-block: hide every transfer to/from this address by default. */
    isBlocked: boolean('is_blocked').notNull().default(false),
    /** Default category for every transfer whose counterparty matches one
     *  of this contact's addresses. NULL = no default; user assigns
     *  categories manually or via the history mirror in sync.ts. */
    categoryId: uuid('category_id').references((): AnyPgColumn => categories.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    userAddrUq: unique('contacts_user_address_key').on(t.userId, t.address),
    userIdx: index('idx_contacts_user').on(t.userId),
  }),
);

/** Additional on-chain addresses bound to a contact. The contact's
 *  primary address still lives on `contacts.address`; this table holds
 *  every secondary address. Contact metadata (label, isBlocked, internal…)
 *  applies to ALL addresses, both primary and secondary. */
export const contactAddresses = pgTable(
  'contact_addresses',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    address: text('address').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    contactAddrUq: unique('contact_addresses_contact_address_key').on(
      t.contactId,
      t.address,
    ),
    addrIdx: index('idx_contact_addresses_address').on(t.address),
  }),
);

// ─── CATEGORY TREES ─────────────────────────────────────────────────────────

export const categoryTrees = pgTable(
  'category_trees',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    treeType: text('tree_type').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    typeCheck: check(
      'category_trees_tree_type_check',
      sql`${t.treeType} IN ('balance_sheet', 'custom')`,
    ),
    userIdx: index('idx_category_trees_user').on(t.userId),
  }),
);

// ─── CATEGORIES ─────────────────────────────────────────────────────────────

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    treeId: uuid('tree_id')
      .notNull()
      .references(() => categoryTrees.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => categories.id, {
      onDelete: 'cascade',
    }),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    treeIdx: index('idx_categories_tree').on(t.treeId),
    parentIdx: index('idx_categories_parent').on(t.parentId),
  }),
);

// ─── CATEGORY ASSIGNMENTS ───────────────────────────────────────────────────

export const categoryAssignments = pgTable(
  'category_assignments',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    transferId: uuid('transfer_id')
      .notNull()
      .references(() => transfers.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
  },
  (t) => ({
    transferCategoryUq: unique('category_assignments_transfer_category_key').on(
      t.transferId,
      t.categoryId,
    ),
    transferIdx: index('idx_cat_assign_transfer').on(t.transferId),
    categoryIdx: index('idx_cat_assign_category').on(t.categoryId),
  }),
);

// ─── RULES ──────────────────────────────────────────────────────────────────

export const rules = pgTable(
  'rules',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ruleType: text('rule_type').notNull(),
    config: jsonb('config').notNull().default({}),
    enabled: boolean('enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    userTypeUq: unique('rules_user_rule_type_key').on(t.userId, t.ruleType),
    userIdx: index('idx_rules_user').on(t.userId),
  }),
);

// ─── KNOWN ADDRESSES (system-curated counterparty labels) ──────────────────

export const knownAddresses = pgTable(
  'known_addresses',
  {
    address: text('address').notNull(),
    blockchain: text('blockchain').notNull().default('solana'),
    name: text('name').notNull(),
    /** dex / cex / staking / lending / perps / bridge / system / wallet */
    category: text('category').notNull().default('protocol'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.address, t.blockchain], name: 'known_addresses_pkey' }),
    nameIdx: index('idx_known_addresses_name').on(t.name),
    categoryIdx: index('idx_known_addresses_category').on(t.category),
  }),
);

// ─── SYNC STATUS ────────────────────────────────────────────────────────────

export const syncStatus = pgTable(
  'sync_status',
  {
    id: uuid('id').primaryKey().default(uuidV4),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('synced'),
    lastSignature: text('last_signature'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    errorMessage: text('error_message'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    statusCheck: check(
      'sync_status_status_check',
      sql`${t.status} IN ('synced', 'syncing', 'error')`,
    ),
    userWalletUq: unique('sync_status_user_wallet_key').on(t.userId, t.walletId),
  }),
);

// ─── WALLET DROPPED SIGS (negative cache for ATA discovery) ────────────────
//
// Signatures we fetched + normalised but that produced zero legs for this
// wallet. Persisted so the next sync's ATA-discovery doesn't re-pull
// enhanced detail for the same dud sigs — Helius credits are billable.
// Wiped on full re-sync (along with `transfers`); cascades on wallet/user
// delete.

export const walletDroppedSigs = pgTable(
  'wallet_dropped_sigs',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.walletId, t.signature], name: 'wallet_dropped_sigs_pkey' }),
    userIdx: index('idx_wallet_dropped_sigs_user').on(t.userId),
  }),
);

// ─── ATA SYNC CURSORS (per-ATA high-water mark) ─────────────────────────────
//
// Per-ATA newest signature seen at the last COMPLETE history walk. The next
// sync passes it as `until` to getSignaturesForAddress so each ATA's walk
// stops at the prior high-water mark instead of re-paginating the full history
// (up to 50k sigs/ATA) every time. Only advanced after a walk that did NOT hit
// the page cap — a capped walk left older sigs unseen, so its newest sig isn't
// a safe floor yet. Wiped on full re-sync (cascades on wallet/user delete).

export const ataSyncCursors = pgTable(
  'ata_sync_cursors',
  {
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'cascade' }),
    ata: text('ata').notNull(),
    lastSignature: text('last_signature').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.walletId, t.ata], name: 'ata_sync_cursors_pkey' }),
  }),
);

// ─── TX EXPLANATIONS (AI-generated tx narratives) ──────────────────────────
//
// Cached plain-English explanations of a transaction's intent, generated on
// demand by services/tx-narrator.ts via Anthropic Claude. Keyed per (user,
// signature) so explanations can fold in user-specific context (own wallet
// labels, address-book labels, transfer notes) without leaking across
// accounts. Signature is immutable on-chain so the cache effectively lives
// forever; manual invalidation is "DELETE FROM tx_explanations WHERE ...".

export const txExplanations = pgTable(
  'tx_explanations',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    content: text('content').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.signature], name: 'tx_explanations_pkey' }),
    userCreatedIdx: index('idx_tx_explanations_user_created').on(t.userId, t.createdAt.desc()),
    // The global daily-budget gate sums token columns WHERE created_at >= today
    // with NO user_id — the user-leading index above can't serve it. A
    // created_at-leading index keeps that whole-table-since-midnight scan cheap
    // as the table grows.
    createdIdx: index('idx_tx_explanations_created').on(t.createdAt),
  }),
);

// ─── APP LOGS ────────────────────────────────────────────────────────────────
//
// Per-user activity log for self-service support. Rows are written by the sync
// orchestrator via clientLog(); retention is time-based (APP_LOGS_RETENTION_DAYS,
// default 30) and swept lazily on write. Read path is strictly per-user.

export const appLogs = pgTable(
  'app_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Nullable so a log line outlives the wallet it referred to.
    walletId: uuid('wallet_id').references(() => wallets.id, { onDelete: 'set null' }),
    level: text('level').notNull(), // 'info' | 'warn' | 'error'
    eventKind: text('event_kind').notNull(), // discriminator from the event dictionary
    message: text('message').notNull(), // already client-safe
    context: jsonb('context'), // safe fields only (walletId, signature, counters)
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userCreatedIdx: index('app_logs_user_created_idx').on(t.userId, t.createdAt.desc()),
  }),
);

// ─── Inferred row + insert types (use these instead of types/index.ts) ──────

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type AuthIdentity = typeof authIdentities.$inferSelect;
export type NewAuthIdentity = typeof authIdentities.$inferInsert;
export type UserLabelEncryption = typeof userLabelEncryption.$inferSelect;
export type NewUserLabelEncryption = typeof userLabelEncryption.$inferInsert;
export type Wallet = typeof wallets.$inferSelect;
export type NewWallet = typeof wallets.$inferInsert;
export type Transfer = typeof transfers.$inferSelect;
export type NewTransfer = typeof transfers.$inferInsert;
export type Contact = typeof contacts.$inferSelect;
export type NewContact = typeof contacts.$inferInsert;
export type ContactAddress = typeof contactAddresses.$inferSelect;
export type NewContactAddress = typeof contactAddresses.$inferInsert;
export type TokenMetadata = typeof tokenMetadata.$inferSelect;
export type NewTokenMetadata = typeof tokenMetadata.$inferInsert;
export type PriceHistory = typeof priceHistory.$inferSelect;
export type NewPriceHistory = typeof priceHistory.$inferInsert;
export type CategoryTree = typeof categoryTrees.$inferSelect;
export type NewCategoryTree = typeof categoryTrees.$inferInsert;
export type Category = typeof categories.$inferSelect;
export type NewCategory = typeof categories.$inferInsert;
export type CategoryAssignment = typeof categoryAssignments.$inferSelect;
export type NewCategoryAssignment = typeof categoryAssignments.$inferInsert;
export type Rule = typeof rules.$inferSelect;
export type NewRule = typeof rules.$inferInsert;
export type SyncStatus = typeof syncStatus.$inferSelect;
export type NewSyncStatus = typeof syncStatus.$inferInsert;
export type KnownAddress = typeof knownAddresses.$inferSelect;
export type NewKnownAddress = typeof knownAddresses.$inferInsert;
export type TxExplanation = typeof txExplanations.$inferSelect;
export type NewTxExplanation = typeof txExplanations.$inferInsert;
export type WalletDroppedSig = typeof walletDroppedSigs.$inferSelect;
export type NewWalletDroppedSig = typeof walletDroppedSigs.$inferInsert;
export type AtaSyncCursor = typeof ataSyncCursors.$inferSelect;
export type NewAtaSyncCursor = typeof ataSyncCursors.$inferInsert;
export type AppLog = typeof appLogs.$inferSelect;
export type NewAppLog = typeof appLogs.$inferInsert;
