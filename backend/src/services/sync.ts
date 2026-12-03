/**
 * Sync service — fetches transfers from Helius and persists them to the database.
 *
 * Key principles (from SPEC §1.3 and §6.3):
 * - Never re-fetch transfers that already exist in DB (dedup by signature composite key)
 * - Cache token metadata (symbol, decimals) in token_metadata table
 * - Use incremental sync via after-signature parameter
 * - Reconcile SWAP legs with accountData; back-fill USD prices from swap ratio
 */
import { eq, and, inArray, sql } from 'drizzle-orm';
import { createHeliusClient, type HeliusClient } from '../adapters/helius.js';
import { normalizeTransactions, detectSwapMisclassifications, detectStakePoolUnstakes, detectVoteWithdrawals, detectValidatorBondOps } from '../adapters/normalize.js';
import { collectMints, prefetchSymbols, makeSymbolResolver } from '../adapters/symbols.js';
import { prefetchPrices } from '../adapters/prices.js';
import { buildImpliedPrices } from '../adapters/implied-prices.js';
import { discoverNewAtaSigs, type AtaDiscovery } from '../adapters/ata-transfers.js';
import { createSpamDetector } from './spam-detector.js';
import { recomputeBlockedForUser, loadBlockedAddresses } from './blocklist.js';
import { backfillPricesForWallet } from './price-backfill.js';
import { assertHeliusBudget, recordHeliusCredits } from './helius-budget.js';
import { reapplyAllContactCategoriesForUser } from './contact-categories.js';
import { clientLog } from './activity-log.js';
import { featureForKind, getWalletKindHandler, userHasModule } from './module-registry.js';
import { reclassifyUnknown } from '../lib/unknown-tx-classifier.js';
import type {
  EnhancedTransaction,
  WalletTransfer,
} from '../adapters/helius-types.js';
import { getDb } from '../db/db.js';
import {
  wallets,
  contacts,
  contactAddresses,
  rules as rulesTable,
  syncStatus,
  tokenMetadata,
  transfers,
  categoryAssignments,
  walletDroppedSigs,
  ataSyncCursors,
  type Wallet,
} from '../db/schema.js';

let heliusClient: HeliusClient | null = null;
let heliusClientOverride: HeliusClient | null = null;

// ─── Per-user recompute fingerprints (W4-6) ─────────────────────────────────
// The spam and blocked recompute passes are pure functions of their inputs
// (trusted set + mint blocklist + detector version for spam; blocked-address
// set for blocked). We remember the input fingerprint of the LAST full
// recompute per user and skip the pass when the fingerprint is unchanged — a
// provable identity. Process-local: a restart just forces one full recompute.
//
// Bump DETECTOR_VERSION on ANY spam-detector.ts heuristic change so a deploy
// forces a full re-sweep (the no-op-sync path historically re-ran for exactly
// this reason).
const DETECTOR_VERSION = 1;
const lastSpamFingerprint = new Map<string, string>();
const lastBlockedFingerprint = new Map<string, string>();

function hashStringSet(values: Iterable<string>): string {
  // Order-independent, cheap. Sorted join — sets here are at most a few
  // thousand addresses, far cheaper than the full-ledger FIFO/scan it gates.
  return [...values].sort().join('\u0000');
}

/** Reset the recompute fingerprints (tests). */
export function _resetRecomputeFingerprintsForTests(): void {
  lastSpamFingerprint.clear();
  lastBlockedFingerprint.clear();
}

function getHeliusClient(): HeliusClient {
  if (heliusClientOverride) return heliusClientOverride;
  if (!heliusClient) {
    const apiKey = process.env['HELIUS_API_KEY'];
    if (!apiKey) throw new Error('HELIUS_API_KEY not set');
    const walletProxyUrl = process.env['HELIUS_WALLET_PROXY_URL'] || undefined;
    heliusClient = createHeliusClient({ apiKey, ...(walletProxyUrl ? { walletProxyUrl } : {}) });
  }
  return heliusClient;
}

// Test seam: inject a fake Helius client so syncWallet can be driven end-to-end
// without network or an API key. Production never calls this (the override stays
// null and getHeliusClient lazy-builds from env). Pass null to reset.
export function __setHeliusClientForTests(c: HeliusClient | null): void {
  heliusClientOverride = c;
}

// Test seam: override ATA-only discovery (which otherwise builds its own RPC
// fetch). Lets golden tests isolate the main iterator path. null = real impl.
type AtaDiscoverFn = (
  owner: string,
  knownSigs: ReadonlySet<string>,
) => Promise<string[] | AtaDiscovery>;
let ataDiscoverOverride: AtaDiscoverFn | null = null;
export function __setAtaDiscoverForTests(fn: AtaDiscoverFn | null): void {
  ataDiscoverOverride = fn;
}

export interface SyncWalletOptions {
  /** Override the global `SYNC_MAX_PAGES` cap for this one call. Used by
   *  the Force-collect-all endpoint to dig past the routine ceiling
   *  (which is sized for regular syncs, not full-history backfills). */
  maxPagesOverride?: number;
}

interface WindowProcessor {
  process(windowTxs: EnhancedTransaction[]): Promise<void>;
  readonly state: { inserted: number; normalized: number; touchedSigs: Set<string>; insertedSlots: number[] };
}

// Run one window of whole EnhancedTransactions through the full pipeline.
async function createWindowProcessor(
  userId: string,
  wallet: Wallet,
  // Lazy: only the unknown-mint branch needs Helius, so SOL-only ingestion works without an API key.
  getClient: () => HeliusClient,
  opts: { forceType?: string; collectSlots?: boolean } = {},
): Promise<WindowProcessor> {
  const db = getDb();
  const walletId = wallet.id;
  const symbolCache = await getCachedTokenMetadata([]); // grows as we discover mints
  const state = { inserted: 0, normalized: 0, touchedSigs: new Set<string>(), insertedSlots: [] as number[] };

  const processWindow = async (windowTxs: EnhancedTransaction[]): Promise<void> => {
    if (windowTxs.length === 0) return;

    // Metadata: fetch only mints not already cached this run. token_metadata is
    // DB-backed so cross-window hits still work; symbolCache memoises in-proc.
    const mints = collectMints(windowTxs);
    const uncached = mints.filter((m) => !symbolCache.has(m));
    if (uncached.length > 0) {
      const dbCached = await getCachedTokenMetadata(uncached);
      for (const [m, e] of dbCached) symbolCache.set(m, e);
      const stillUncached = uncached.filter((m) => !symbolCache.has(m));
      if (stillUncached.length > 0) {
        const fetched = await prefetchSymbols(getClient(), stillUncached);
        for (const [mint, entry] of fetched) {
          symbolCache.set(mint, entry);
          await cacheTokenMetadata(mint, entry.symbol, entry.decimals);
        }
      }
    }
    const resolve = makeSymbolResolver(symbolCache);

    const normalised = normalizeTransactions(windowTxs, {
      wallet: wallet.address,
      resolveSymbol: resolve,
      mode: 'leg',
    });
    state.normalized += normalised.length;
    for (const n of normalised) state.touchedSigs.add(n.signature);

    // Negative-cache: window sigs that produced zero legs. Zero-leg-ness is a
    // pure per-tx function, so per-window == whole-run (PK dedups any overlap).
    try {
      const sigsWithLegs = new Set(normalised.map((n) => n.signature));
      const dropped = windowTxs.map((tx) => tx.signature).filter((sig) => !sigsWithLegs.has(sig));
      if (dropped.length > 0) {
        const CHUNK = 1000;
        for (let i = 0; i < dropped.length; i += CHUNK) {
          await db
            .insert(walletDroppedSigs)
            .values(dropped.slice(i, i + CHUNK).map((sig) => ({ userId, walletId, signature: sig })))
            .onConflictDoNothing();
        }
      }
    } catch (err) {
      console.error('[sync] Failed to update wallet_dropped_sigs (non-fatal):', err);
    }

    if (normalised.length === 0) return;

    const priceTable = await prefetchPrices(
      normalised.map((t) => ({ mint: t.mint, timestamp: t.timestamp })),
      { bucketSeconds: 300 },
    );
    if (priceTable.rateLimited) {
      await clientLog(userId, walletId, { kind: 'provider_rate_limited', provider: 'prices', droppedCount: 0 });
    }
    const txTypeBySig = new Map(windowTxs.map((tx) => [tx.signature, tx.type]));
    const txBySig = new Map(windowTxs.map((tx) => [tx.signature, tx]));
    const impliedPrices = buildImpliedPrices(normalised, txTypeBySig, priceTable);
    const swapMistypes = detectSwapMisclassifications(normalised, txTypeBySig);
    const unstakeMistypes = detectStakePoolUnstakes(normalised, txBySig);
    const voteWithdrawals = detectVoteWithdrawals(normalised, txBySig);
    const bondOps = detectValidatorBondOps(normalised, txBySig);

    // Per-window spam detector. Insert-time spam is best-effort; the whole-user
    // recompute pass after the loop is authoritative for the cross-wallet
    // retroactive flag. Building it per window with the current trusted set
    // matches today's behavior (the detector was built once pre-loop, same set).
    const trustedAddresses = await loadTrustedAddresses(userId);
    const spamBlocklist = await loadSpamMintBlocklist(userId);
    const spamDetector = createSpamDetector(trustedAddresses, {
      priceFor: (mint, ts) => priceTable.get(mint, ts),
      spamMints: spamBlocklist.mints,
      spamSymbols: spamBlocklist.symbols,
    });

    interface PendingRow {
      row: typeof transfers.$inferInsert;
      leg: WalletTransfer;
      tx: EnhancedTransaction | undefined;
      type: string;
      isSpam: boolean;
      isRentOverhead: boolean;
    }
    const dedupKeyOf = (r: { signature: string; walletId: string; mint: string; direction: string; fromAddress: string; toAddress: string; amountRaw: string }) =>
      [r.signature, r.walletId, r.mint, r.direction, r.fromAddress, r.toAddress, r.amountRaw].join('\u0000');

    const pending = new Map<string, PendingRow>();
    for (const t of normalised) {
      const tx = txBySig.get(t.signature);
      if (swapMistypes.has(t.signature) && !t.forcedType) t.forcedType = 'SWAP';
      if (unstakeMistypes.has(t.signature) && !t.forcedType) t.forcedType = 'UNSTAKE_SOL';
      if (voteWithdrawals.has(t.signature) && !t.forcedType) t.forcedType = 'VOTE_WITHDRAW';
      const bondType = bondOps.get(t.signature);
      if (bondType && !t.forcedType) t.forcedType = bondType;
      if (opts.forceType) t.forcedType = opts.forceType;
      const priceUsd = impliedPrices.get(t.signature, t.mint) ?? priceTable.get(t.mint, t.timestamp);
      const spam = spamDetector.evaluate(t);
      const rentOverhead = isStakeRentOverhead(t, tx);
      // NOTE: keep `type` ON the row — a rest-destructure (`const { type, ...row }`)
      // dropped it from the INSERT payload, so every leg fell back to the column
      // default 'TRANSFER' (swaps/stakes all looked like plain transfers).
      const row = buildTransferRow(
        userId, walletId, wallet.address, wallet.blockchain, t, tx, priceUsd, spam.isSpam, spam.reason, rentOverhead,
      );
      pending.set(dedupKeyOf(row as Parameters<typeof dedupKeyOf>[0]), {
        row, leg: t, tx, type: row.type, isSpam: spam.isSpam, isRentOverhead: rentOverhead,
      });
    }

    const pendingRows = [...pending.values()];
    const BATCH = 500;
    for (let i = 0; i < pendingRows.length; i += BATCH) {
      const chunk = pendingRows.slice(i, i + BATCH);
      const returned = await db
        .insert(transfers)
        .values(chunk.map((p) => p.row))
        .onConflictDoNothing({ target: [...DEDUP_TARGET] })
        .returning({
          id: transfers.id,
          signature: transfers.signature,
          walletId: transfers.walletId,
          mint: transfers.mint,
          direction: transfers.direction,
          fromAddress: transfers.fromAddress,
          toAddress: transfers.toAddress,
          amountRaw: transfers.amountRaw,
          slot: transfers.slot,
        });
      state.inserted += returned.length;
      for (const r of returned) {
        if (opts.collectSlots && r.slot != null) state.insertedSlots.push(Number(r.slot));
        const p = pending.get(dedupKeyOf(r));
        if (!p || p.isSpam || p.isRentOverhead) continue;
        await autoAssignCategoryFromHistory(userId, r.id, p.leg.counterparty);
      }
    }
    // window scope (windowTxs, normalised, maps, pending) drops out of scope here
  };

  return { process: processWindow, state };
}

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
): Promise<{ inserted: number; normalized: number; insertedSlots: number[] }> {
  if (txs.length === 0) return { inserted: 0, normalized: 0, insertedSlots: [] };
  const wp = await createWindowProcessor(userId, wallet, getHeliusClient, { ...opts, collectSlots: true });
  await wp.process(txs);
  await recomputeSwapTypesForUser(userId, [...wp.state.touchedSigs]);
  return { inserted: wp.state.inserted, normalized: wp.state.normalized, insertedSlots: wp.state.insertedSlots };
}

export async function syncWallet(
  userId: string,
  walletId: string,
  opts: SyncWalletOptions = {},
): Promise<{ inserted: number; total: number }> {
  const db = getDb();
  const [wallet] = await db
    .select()
    .from(wallets)
    .where(and(eq(wallets.id, walletId), eq(wallets.userId, userId)));
  if (!wallet) throw new Error(`Wallet ${walletId} not found for user ${userId}`);
  if (wallet.kind !== 'wallet') {
    const feature = featureForKind(wallet.kind);
    const handler = getWalletKindHandler(wallet.kind);
    if (!feature || !handler || !(await userHasModule(userId, feature))) {
      await markModuleDisabled(userId, walletId);
      return { inserted: 0, total: 0 };
    }
    return handler.sync(userId, wallet);
  }

  // Ciphertext labels (prefix enc:v1:) must not surface in human-readable log entries.
  const safeWalletLabel = wallet.label && !wallet.label.startsWith('enc:v1:') ? wallet.label : wallet.address;
  await clientLog(userId, walletId, { kind: 'sync_started', wallet: safeWalletLabel });

  // Global daily Helius credit budget (disabled unless HELIUS_DAILY_CREDIT_BUDGET
  // is set). Sync is the dominant credit consumer; gate it before any fetch so a
  // botswarm or one abusive account can't burn the monthly plan in a day.
  assertHeliusBudget();

  const client = getHeliusClient();

  const [status] = await db
    .select({ lastSignature: syncStatus.lastSignature })
    .from(syncStatus)
    .where(and(eq(syncStatus.walletId, walletId), eq(syncStatus.userId, userId)));

  const maxPages = opts.maxPagesOverride ?? parseInt(process.env['SYNC_MAX_PAGES'] ?? '50');
  console.log(
    `[sync] Starting sync for wallet ${wallet.address} (${wallet.label ?? 'no label'}, maxPages=${maxPages})`,
  );

  // Streaming pipeline (W4-5): instead of draining the ENTIRE history into one
  // array (OOM on a 5000-page force-collect), process the iterator in per-PAGE
  // windows — normalize -> price -> insert -> free per window. A Helius page is
  // signature-granular (one EnhancedTransaction carries ALL legs of one sig),
  // so a window never splits a signature's legs: per-window swap-grouping,
  // implied prices, and the zero-leg negative-cache diff are each equivalent to
  // the whole-run computation. Across windows we keep only tiny accumulators.
  const wp = await createWindowProcessor(userId, wallet, () => client);
  const processWindow = wp.process;
  const fetchedSigs = new Set<string>(); // root-path sigs (for ATA dedup)
  let newestSig: string | null = null; // first tx of the first page = newest

  // -- Root-path: stream the address iterator in 100-tx windows ---------------
  let window: EnhancedTransaction[] = [];
  for await (const tx of client.iterateTransactionsByAddress({
    address: wallet.address,
    limit: 100,
    afterSignature: status?.lastSignature ?? undefined,
    maxPages,
  })) {
    if (newestSig === null) newestSig = tx.signature; // first tx = newest of run
    fetchedSigs.add(tx.signature);
    window.push(tx);
    if (window.length >= 100) {
      // Re-check the daily budget every page so a long force-collect aborts
      // mid-run when the cap is crossed, not just at entry — partial inserts are
      // idempotent and the cursor only advances at the end, so it resumes later.
      assertHeliusBudget();
      // Coarse credit estimate per fetched page (Enhanced API + symbol/price
      // enrichment). Records into the daily budget; no-op when the gate is off.
      recordHeliusCredits(window.length);
      await processWindow(window);
      window = [];
    }
  }
  if (window.length > 0) {
    recordHeliusCredits(window.length);
    await processWindow(window);
    window = [];
  }

  // -- ATA-only path: needs the COMPLETE root sig set before it runs ----------
  // SPL transfers to/from the wallet's ATAs where the root pubkey isn't in
  // accountKeys; the address walk misses them. dedup_key catches any overlap.
  // Best-effort -- failures here don't sink the whole sync.
  try {
    const dbSigsRows = await db
      .select({ signature: transfers.signature })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.walletId, walletId)));
    const knownSigs = new Set<string>(dbSigsRows.map((r) => r.signature));
    const droppedRows = await db
      .select({ signature: walletDroppedSigs.signature })
      .from(walletDroppedSigs)
      .where(eq(walletDroppedSigs.walletId, walletId));
    for (const r of droppedRows) knownSigs.add(r.signature);
    for (const sig of fetchedSigs) knownSigs.add(sig); // complete root set

    let newAtaSigs: string[];
    let ataCursorsToPersist: Map<string, string> | null = null;
    if (ataDiscoverOverride) {
      const r = await ataDiscoverOverride(wallet.address, knownSigs);
      if (Array.isArray(r)) {
        newAtaSigs = r;
      } else {
        newAtaSigs = r.signatures;
        ataCursorsToPersist = r.cursors;
      }
    } else {
      // Load per-ATA high-water marks so each ATA walk pulls only NEW sigs.
      const cursorRows = await db
        .select({ ata: ataSyncCursors.ata, lastSignature: ataSyncCursors.lastSignature })
        .from(ataSyncCursors)
        .where(eq(ataSyncCursors.walletId, walletId));
      const cursors = new Map(cursorRows.map((c) => [c.ata, c.lastSignature] as const));
      const discovery = await discoverNewAtaSigs(wallet.address, knownSigs, { cursors });
      newAtaSigs = discovery.signatures;
      ataCursorsToPersist = discovery.cursors;
    }
    const persistAtaCursors = async (): Promise<void> => {
      if (!ataCursorsToPersist || ataCursorsToPersist.size === 0) return;
      for (const [ata, sig] of ataCursorsToPersist) {
        await db
          .insert(ataSyncCursors)
          .values({ walletId, ata, lastSignature: sig })
          .onConflictDoUpdate({
            target: [ataSyncCursors.walletId, ataSyncCursors.ata],
            set: { lastSignature: sig, updatedAt: new Date() },
          });
      }
    };
    if (newAtaSigs.length > 0) {
      console.log(`[sync] Found ${newAtaSigs.length} ATA-only signatures, fetching detail...`);
      const chunkSize = 100;
      for (let i = 0; i < newAtaSigs.length; i += chunkSize) {
        const slice = newAtaSigs.slice(i, i + chunkSize);
        assertHeliusBudget();
        recordHeliusCredits(slice.length);
        const txs = await client.getTransactionsBatch(slice);
        await processWindow(txs); // ATA chunk is its own window
      }
    }
    // Advance the per-ATA high-water cursors ONLY after every discovered
    // signature above has been fetched and inserted. A mid-fetch/insert throw
    // skips this (caught below) so the cursor stays put and the next sync
    // re-walks the un-persisted tail — dedup_key collapses the overlap.
    // Persisting before the insert would orphan those ATA-only transfers
    // permanently on any failure. (SYNC-001)
    await persistAtaCursors();
  } catch (err) {
    console.error('[sync] ATA discovery failed (non-fatal):', err);
  }

  if (wp.state.touchedSigs.size === 0 && fetchedSigs.size === 0) {
    console.log(`[sync] No new transactions for wallet ${wallet.address}`);
  }

  // Whole-run post-passes (DB-backed -- never needed the in-memory buffer). They
  // run ONCE after every window is durably inserted, so the spam 2nd pass still
  // sees rows from every window (cross-wallet retroactive flag preserved) and
  // the swap reclassification covers every signature this run touched. Empty
  // price table is fine: the spam recompute re-reads prices from the DB-backed
  // price_history cache, and the SOL-lamport / exact-match rules need no price.
  await recomputeSpamIfInputsChanged(userId, { get: () => null });
  await recomputeBlockedIfNeeded(userId, wp.state.inserted);
  await recomputeSwapTypesForUser(userId, [...wp.state.touchedSigs]);

  if (wp.state.inserted > 0) {
    // Best-effort backfill of price_usd=NULL rows from the last 30 days.
    try {
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
      const { scanned, updated } = await backfillPricesForWallet(userId, walletId, { since });
      if (scanned > 0) {
        console.log(`[sync] Price backfill: ${updated}/${scanned} rows updated (last 30d)`);
      }
    } catch (err) {
      console.error('[sync] Price backfill failed (non-fatal):', err);
    }
  }

  try {
    await reapplyAllContactCategoriesForUser(userId);
  } catch (err) {
    console.error('[sync] Contact-category reapply failed (non-fatal):', err);
  }

  // Advance the cursor EXACTLY ONCE, here at the very end -- only after every
  // window is durably inserted and all post-passes ran. A mid-run failure
  // never reaches this line, so the cursor stays put and the next sync re-walks
  // the un-persisted tail (dedup_key collapses the overlap). markSynced
  // COALESCEs null, so a no-op run keeps the old cursor.
  await markSynced(userId, walletId, newestSig);

  console.log(
    `[sync] Done: ${wp.state.inserted} new transfers inserted (${wp.state.normalized} total normalized)`,
  );
  await clientLog(userId, walletId, {
    kind: 'sync_completed',
    transfersFound: wp.state.normalized,
    newTransfers: wp.state.inserted,
  });
  return { inserted: wp.state.inserted, total: wp.state.normalized };
}

export async function syncAllWallets(userId: string): Promise<void> {
  const db = getDb();
  const rows = await db.select().from(wallets).where(eq(wallets.userId, userId));
  for (const wallet of rows) {
    try {
      await syncWallet(userId, wallet.id);
    } catch (err) {
      console.error(`[sync] Error syncing wallet ${wallet.address}:`, err);
      await db
        .update(syncStatus)
        .set({
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Unknown error',
          updatedAt: new Date(),
        })
        .where(and(eq(syncStatus.walletId, wallet.id), eq(syncStatus.userId, userId)));
    }
  }
}

// ─── DB helpers ─────────────────────────────────────────────────────────────

/**
 * "System dust" — tiny SOL movements that are pure protocol overhead, not
 * real value transfer. Three families on Solana share this property:
 *
 *   1. Stake-program rent (~0.00228288 SOL): every stake-account
 *      stake / deactivate / withdraw / merge surfaces this rent as a
 *      transfer on the wallet, even though the principal stays put.
 *
 *   2. Associated Token Account rent (~0.00203928 SOL): paid when the
 *      wallet creates an ATA for a new SPL mint, returned when the ATA
 *      is closed. Helius emits CREATE_ACCOUNT / INITIALIZE_ACCOUNT /
 *      CLOSE_ACCOUNT events for these.
 *
 *   3. Native-balance sync (SYNC_NATIVE): rebalances a wSOL ATA against
 *      its underlying SOL.
 *
 * All of these are dust legs (≤ 0.005 SOL) on the SOL mint. The threshold
 * is generous enough to absorb small variations across forks/versions.
 */
const SYSTEM_DUST_TYPES = new Set([
  // Stake program
  'STAKE',
  'DEACTIVATE_STAKE',
  'DEACTIVATE_LIQUID_STAKE',
  'WITHDRAW_STAKE',
  'UNSTAKE_SOL',
  'INSTANT_UNSTAKE',
  'MERGE_STAKE_ACCOUNTS',
  // ATA / SPL housekeeping
  'INITIALIZE_ACCOUNT',
  'CREATE_ACCOUNT',
  'CLOSE_ACCOUNT',
  'SYNC_NATIVE',
]);
// 0.005 SOL covers stake rent (0.00228288), ATA rent (0.00203928) and
// minor variation on either side without catching legitimate transfers.
const SYSTEM_DUST_LAMPORTS_MAX = 5_000_000n;

/**
 * Decide what `transfers.type` to persist:
 *   1. forcedType (e.g. 'FEE' from synthesised fee row) wins.
 *   2. Otherwise tx.type from Helius — but if Helius said UNKNOWN, give the
 *      reclassifier a shot at recognising bridges / vanilla transfers.
 *   3. Default to 'TRANSFER' when we have no info at all.
 */
function resolveTransferType(
  forcedType: string | undefined,
  tx: EnhancedTransaction | undefined,
): string {
  if (forcedType) return forcedType;
  if (!tx) return 'TRANSFER';
  if (tx.type === 'UNKNOWN') {
    const hasMovement =
      (tx.nativeTransfers?.length ?? 0) > 0 || (tx.tokenTransfers?.length ?? 0) > 0;
    const promoted = reclassifyUnknown(tx, { hasMovement });
    if (promoted) return promoted;
  }
  return tx.type ?? 'TRANSFER';
}

function isStakeRentOverhead(
  t: WalletTransfer,
  tx: EnhancedTransaction | undefined,
): boolean {
  const txType = t.forcedType ?? tx?.type;
  if (!txType || !SYSTEM_DUST_TYPES.has(txType)) return false;
  if (t.mint !== 'So11111111111111111111111111111111111111111') return false;
  try {
    return BigInt(t.amountRaw) <= SYSTEM_DUST_LAMPORTS_MAX;
  } catch {
    return false;
  }
}

// The 7-column dedup target — MUST stay byte-identical to transfers_dedup_key
// (schema.ts). Single source of truth so the single-row and batch insert paths
// can never drift. amountRaw is load-bearing: one signature can carry multiple
// legs to the same destination with different amounts (rent + principal).
const DEDUP_TARGET = [
  transfers.signature,
  transfers.walletId,
  transfers.mint,
  transfers.direction,
  transfers.fromAddress,
  transfers.toAddress,
  transfers.amountRaw,
] as const;

function buildTransferRow(
  userId: string,
  walletId: string,
  walletAddress: string,
  blockchain: string,
  t: WalletTransfer,
  tx: EnhancedTransaction | undefined,
  priceUsd: number | null,
  isSpam: boolean,
  spamReason: string | null,
  isRentOverhead: boolean,
): typeof transfers.$inferInsert & { type: string } {
  const from = t.direction === 'out' ? walletAddress : t.counterparty;
  const to = t.direction === 'out' ? t.counterparty : walletAddress;
  const type = resolveTransferType(t.forcedType, tx);
  return {
    userId,
    walletId,
    signature: t.signature,
    blockTime: new Date(t.timestamp * 1000),
    direction: t.direction,
    fromAddress: from,
    toAddress: to,
    mint: t.mint,
    symbol: t.symbol,
    amount: String(t.amount),
    amountRaw: t.amountRaw,
    decimals: t.decimals,
    type,
    priceUsd: priceUsd != null ? String(priceUsd) : null,
    blockchain,
    source: 'helius',
    txSource: tx?.source ?? null,
    // Lift slot + the ORIGINAL Helius type into dedicated columns so the
    // dashboard epoch range and the swap demote-target don't detoast raw_data.
    slot: tx?.slot != null ? String(tx.slot) : null,
    txType: tx?.type ?? null,
    rawData: tx ?? null,
    syncedAt: new Date(),
    isSpam,
    spamReason,
    isRentOverhead,
  };
}

/**
 * Mirror the most-recent category assignments for this counterparty onto
 * a freshly inserted row. Idempotent — ON CONFLICT DO NOTHING.
 */
async function autoAssignCategoryFromHistory(
  userId: string,
  newTransferId: string,
  counterparty: string,
): Promise<void> {
  const db = getDb();
  const rows = await db.execute<{ category_id: string }>(sql`
    SELECT ca.category_id
    FROM ${transfers} t
    JOIN ${categoryAssignments} ca ON ca.transfer_id = t.id
    WHERE t.user_id = ${userId}
      AND t.id <> ${newTransferId}
      AND (t.from_address = ${counterparty} OR t.to_address = ${counterparty})
    ORDER BY t.block_time DESC
    LIMIT 5
  `);
  if (rows.rows.length === 0) return;
  for (const row of rows.rows) {
    await db
      .insert(categoryAssignments)
      .values({ transferId: newTransferId, categoryId: row.category_id })
      .onConflictDoNothing({
        target: [categoryAssignments.transferId, categoryAssignments.categoryId],
      });
  }
}

async function getCachedTokenMetadata(
  mints: string[],
): Promise<Map<string, { symbol: string | null; decimals: number | null }>> {
  const result = new Map<string, { symbol: string | null; decimals: number | null }>();
  if (mints.length === 0) return result;
  const db = getDb();
  const rows = await db
    .select()
    .from(tokenMetadata)
    .where(inArray(tokenMetadata.mint, mints));
  for (const row of rows) {
    result.set(row.mint, { symbol: row.symbol, decimals: row.decimals });
  }
  return result;
}

async function cacheTokenMetadata(
  mint: string,
  symbol: string | null,
  decimals: number | null,
): Promise<void> {
  const db = getDb();
  await db
    .insert(tokenMetadata)
    .values({ mint, blockchain: 'solana', symbol, decimals })
    .onConflictDoUpdate({
      target: [tokenMetadata.mint, tokenMetadata.blockchain],
      set: { symbol, decimals, fetchedAt: new Date() },
    });
}

/**
 * Build the set of trusted addresses for spam detection:
 *   - the user's own wallets
 *   - contacts they've marked as internal=true
 *   - every outgoing-transfer destination they've actually paid before
 *   - every incoming-transfer sender whose USD value is non-dust (≥ $1).
 *     This catches the case where a meaningful payer (e.g. a CEX hot wallet
 *     sending you 336 SOL) becomes a spoofing target without the user ever
 *     having paid it back.
 */
const TRUSTED_INCOMING_USD_FLOOR = 1;

async function loadTrustedAddresses(userId: string): Promise<string[]> {
  const db = getDb();
  const myWallets = await db
    .select({ address: wallets.address })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  const meContacts = await db
    .select({ address: contacts.address })
    .from(contacts)
    .where(and(eq(contacts.userId, userId), eq(contacts.internal, true)));
  // Additional addresses of "me" contacts also count as the user's own.
  const meContactExtras = await db
    .select({ address: contactAddresses.address })
    .from(contactAddresses)
    .innerJoin(contacts, eq(contacts.id, contactAddresses.contactId))
    .where(and(eq(contacts.userId, userId), eq(contacts.internal, true)));
  const outgoingPeers = await db
    .selectDistinct({ address: transfers.toAddress })
    .from(transfers)
    .where(and(eq(transfers.userId, userId), eq(transfers.direction, 'out')));
  // Significant incoming senders. amount and price_usd are numeric strings,
  // we cast and multiply in SQL to avoid pulling rows into JS.
  const incomingPeersResult = await db.execute<{ from_address: string }>(
    sql`SELECT DISTINCT from_address
        FROM ${transfers}
        WHERE user_id = ${userId}
          AND direction = 'in'
          AND price_usd IS NOT NULL
          AND (amount::numeric * price_usd::numeric) >= ${TRUSTED_INCOMING_USD_FLOOR}`,
  );
  const incomingPeers =
    'rows' in incomingPeersResult
      ? (incomingPeersResult as { rows: Array<{ from_address: string }> }).rows
      : (incomingPeersResult as Array<{ from_address: string }>);

  const set = new Set<string>();
  for (const r of myWallets) set.add(r.address);
  for (const r of meContacts) set.add(r.address);
  for (const r of meContactExtras) set.add(r.address);
  for (const r of outgoingPeers) if (r.address) set.add(r.address);
  for (const r of incomingPeers) if (r.from_address) set.add(r.from_address);
  return [...set];
}

/**
 * After every sync we re-evaluate is_spam across the user's full ledger. Two
 * reasons: (1) a fresh outgoing payment may have just turned a previously
 * unknown counterparty into a trusted target, retroactively exposing earlier
 * dust as spoofing; (2) the detector's heuristics may have changed since
 * the rows were first inserted.
 */
// W4-6 skip wrapper used ONLY by the sync paths: skip the full whole-ledger
// spam recompute when its inputs (global trusted set + mint blocklist +
// detector version) are byte-identical to the last recompute for this user.
// When the trusted set is unchanged, no new lookalike target exists for ANY
// row, so the full scan is a provable no-op. Route callers (rule edits) keep
// calling recomputeSpamForUser directly — they always want a real recompute.
// MUST be called at the same point the real recompute reads its inputs
// (pre-backfill), so the fingerprint reflects exactly what the scan would see.
async function recomputeSpamIfInputsChanged(
  userId: string,
  priceTable: { get(mint: string, timestamp: number): number | null },
): Promise<void> {
  const trusted = await loadTrustedAddresses(userId);
  const spamBlocklist = await loadSpamMintBlocklist(userId);
  const fingerprint = [
    DETECTOR_VERSION,
    hashStringSet(trusted),
    hashStringSet(spamBlocklist.mints),
    hashStringSet([...spamBlocklist.symbols].map((s) => s.toLowerCase())),
  ].join('|');
  if (lastSpamFingerprint.get(userId) === fingerprint) return; // provable no-op
  await recomputeSpamForUser(userId, priceTable, { trusted, spamBlocklist });
  lastSpamFingerprint.set(userId, fingerprint);
}

// W4-6 skip wrapper for the blocked pass (sync paths only). is_blocked is a
// pure function of (row counterparty, blocked-set); sync never mutates the
// blocked-set. So when the set is unchanged AND no rows were inserted, the
// clear-all+reflag-all is a byte-identical identity — skip it (also avoids
// dead-tuple churn). Block/unblock/PATCH routes keep the full recompute.
async function recomputeBlockedIfNeeded(userId: string, inserted: number): Promise<void> {
  const blocked = await loadBlockedAddresses(userId);
  const fingerprint = hashStringSet(blocked);
  if (inserted === 0 && lastBlockedFingerprint.get(userId) === fingerprint) return;
  await recomputeBlockedForUser(userId);
  lastBlockedFingerprint.set(userId, fingerprint);
}

export async function recomputeSpamForUser(
  userId: string,
  priceTable: { get(mint: string, timestamp: number): number | null },
  preloaded?: { trusted: string[]; spamBlocklist: { mints: Set<string>; symbols: Set<string> } },
): Promise<void> {
  const db = getDb();
  const trusted = preloaded?.trusted ?? await loadTrustedAddresses(userId);
  const spamBlocklist = preloaded?.spamBlocklist ?? await loadSpamMintBlocklist(userId);
  const detector = createSpamDetector(trusted, {
    priceFor: (mint, ts) => priceTable.get(mint, ts),
    spamMints: spamBlocklist.mints,
    spamSymbols: spamBlocklist.symbols,
  });

  // Scan all directions — address-poisoning detection short-circuits to
  // false on non-incoming rows, but the user-curated spam-mint blocklist
  // applies to both directions so the user's view stays clean.
  const candidates = await db
    .select({
      id: transfers.id,
      signature: transfers.signature,
      blockTime: transfers.blockTime,
      direction: transfers.direction,
      mint: transfers.mint,
      symbol: transfers.symbol,
      amount: transfers.amount,
      amountRaw: transfers.amountRaw,
      decimals: transfers.decimals,
      fromAddress: transfers.fromAddress,
      toAddress: transfers.toAddress,
      isSpam: transfers.isSpam,
    })
    .from(transfers)
    .where(eq(transfers.userId, userId));

  // Evaluate every row, then flip verdicts in BATCHES rather than one UPDATE
  // per changed row (which was thousands of sequential round-trips for an
  // active wallet on every sync). Rows turning spam carry a reason, so they're
  // keyed by reason; rows turning clean are a single id list.
  const toSpamByReason = new Map<string, string[]>();
  const toClean: string[] = [];
  for (const row of candidates) {
    const fakeLeg: WalletTransfer = {
      signature: row.signature,
      timestamp: Math.floor(row.blockTime.getTime() / 1000),
      direction: row.direction as 'in' | 'out',
      counterparty: row.direction === 'in' ? row.fromAddress : row.toAddress,
      mint: row.mint,
      symbol: row.symbol,
      amount: Number(row.amount),
      amountRaw: row.amountRaw,
      decimals: row.decimals,
    };
    const verdict = detector.evaluate(fakeLeg);
    if (verdict.isSpam === row.isSpam) continue;
    if (verdict.isSpam) {
      const reason = verdict.reason ?? '';
      const arr = toSpamByReason.get(reason) ?? [];
      arr.push(row.id);
      toSpamByReason.set(reason, arr);
    } else {
      toClean.push(row.id);
    }
  }

  const CHUNK = 1000;
  for (const [reason, ids] of toSpamByReason) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      await db
        .update(transfers)
        .set({ isSpam: true, spamReason: reason || null })
        .where(inArray(transfers.id, ids.slice(i, i + CHUNK)));
    }
  }
  for (let i = 0; i < toClean.length; i += CHUNK) {
    await db
      .update(transfers)
      .set({ isSpam: false, spamReason: null })
      .where(inArray(transfers.id, toClean.slice(i, i + CHUNK)));
  }
}

/** Load the user's mark_spam_mint rule. Returns empty sets when missing or
 *  disabled — so the spam-detector treats it as a no-op. */
async function loadSpamMintBlocklist(
  userId: string,
): Promise<{ mints: Set<string>; symbols: Set<string> }> {
  const db = getDb();
  const [rule] = await db
    .select({ config: rulesTable.config })
    .from(rulesTable)
    .where(
      and(
        eq(rulesTable.userId, userId),
        eq(rulesTable.ruleType, 'mark_spam_mint'),
        eq(rulesTable.enabled, true),
      ),
    );
  const cfg = (rule?.config ?? {}) as { mints?: unknown; symbols?: unknown };
  const mints = new Set(
    (Array.isArray(cfg.mints) ? cfg.mints : [])
      .map((m) => (typeof m === 'string' ? m.trim() : ''))
      .filter((m) => m.length > 0),
  );
  const symbols = new Set(
    (Array.isArray(cfg.symbols) ? cfg.symbols : [])
      .map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
      .filter((s) => s.length > 0),
  );
  return { mints, symbols };
}

/**
 * Two-way swap-type reconciliation:
 *   1. Promote INITIALIZE_ACCOUNT / CREATE_ACCOUNT rows to SWAP when the
 *      per-signature leg structure looks like a swap (out-leg in mint A
 *      + in-leg in mint B). Mirrors `detectSwapMisclassifications` in
 *      normalize.ts but runs against already-stored rows so the upgrade
 *      lands without forcing a resync.
 *
 *   2. Demote SWAP rows that have NO opposite-direction leg from the
 *      user's perspective (e.g. a Jupiter Limit Order keeper paying
 *      225 Verse into the wallet). Pre-fix `detectSwapMisclassifications`
 *      missed the both-directions guard and force-typed every such
 *      one-sided receipt to SWAP. Demote restores them to the original
 *      Helius type (`raw_data->>'type'`) so they read as TRANSFER /
 *      INITIALIZE_ACCOUNT / whatever they really were.
 */
// A signature's swap classification depends ONLY on that signature's own legs
// (grouped below) — never on the trusted set, prices, or other signatures. So
// once classified it's at a stable fixed point (transfers are append-only on
// the dedup key; type is the only mutated column and the UPDATEs converge).
// `signatures` scopes the candidate scan to just the sigs the current sync
// touched, avoiding a full-ledger detoast of raw_data->>'type' on every sync.
// All legs of a signature share one walletId (dedup_key includes it), so
// scoping by signature still gathers the complete leg set. Omit `signatures`
// (or pass undefined) to force the full-ledger sweep (manual rebuild path).
async function recomputeSwapTypesForUser(userId: string, signatures?: string[]): Promise<void> {
  // Empty scope (e.g. a no-op sync with zero new sigs) → nothing to reclassify.
  if (signatures !== undefined && signatures.length === 0) return;
  const db = getDb();
  // Step 1: pull the user's INITIALIZE_ACCOUNT / CREATE_ACCOUNT / SWAP
  // rows plus the original Helius type so the demote path knows what to
  // restore each row to.
  const candidates = await db
    .select({
      signature: transfers.signature,
      mint: transfers.mint,
      direction: transfers.direction,
      amountRaw: transfers.amountRaw,
      type: transfers.type,
      // Original Helius type — from the dedicated tx_type column (0023),
      // COALESCEd to the JSONB for any un-backfilled legacy row. The demote
      // path restores a mis-typed SWAP back to this.
      rawType: sql<string | null>`COALESCE(${transfers.txType}, ${transfers.rawData}->>'type')`,
    })
    .from(transfers)
    .where(
      and(
        eq(transfers.userId, userId),
        inArray(transfers.type, ['INITIALIZE_ACCOUNT', 'CREATE_ACCOUNT', 'SWAP']),
        ...(signatures !== undefined ? [inArray(transfers.signature, signatures)] : []),
      ),
    );

  // Step 2: group by signature in memory.
  interface SigInfo {
    hasMistype: boolean;
    hasSwap: boolean;
    ins: Set<string>;
    outs: Set<string>;
    rawType: string | null;
  }
  const bySig = new Map<string, SigInfo>();
  for (const r of candidates) {
    const e = bySig.get(r.signature) ?? {
      hasMistype: false,
      hasSwap: false,
      ins: new Set<string>(),
      outs: new Set<string>(),
      rawType: null,
    };
    if (r.type === 'INITIALIZE_ACCOUNT' || r.type === 'CREATE_ACCOUNT') e.hasMistype = true;
    if (r.type === 'SWAP') e.hasSwap = true;
    // Exclude system rent-dust SOL legs (ATA/stake rent) from the swap-side
    // check — a bare deposit's only SOL out-leg is rent, not a swap. Must match
    // detectSwapMisclassifications so promote/demote agree. (rent tx 5Tmj8FF…)
    let rentDust = false;
    if (r.mint === 'So11111111111111111111111111111111111111111') {
      try { rentDust = BigInt(r.amountRaw) <= SYSTEM_DUST_LAMPORTS_MAX; } catch { rentDust = false; }
    }
    if (!rentDust) {
      if (r.direction === 'in') e.ins.add(r.mint);
      else e.outs.add(r.mint);
    }
    // All legs of one signature share the same Helius `tx.type` — first
    // non-null wins, the rest are guaranteed equal.
    if (e.rawType === null && r.rawType) e.rawType = r.rawType;
    bySig.set(r.signature, e);
  }

  // Step 3: classify each signature.
  const sigsToPromote: string[] = [];
  const sigsToDemote: Array<{ signature: string; rawType: string }> = [];
  for (const [sig, info] of bySig) {
    const hasBothDirections = info.ins.size > 0 && info.outs.size > 0;
    let asymmetric = false;
    if (hasBothDirections) {
      for (const m of info.ins) if (!info.outs.has(m)) { asymmetric = true; break; }
      if (!asymmetric) {
        for (const m of info.outs) if (!info.ins.has(m)) { asymmetric = true; break; }
      }
    }
    const isSwapLike = asymmetric && hasBothDirections;

    if (info.hasMistype && isSwapLike) {
      sigsToPromote.push(sig);
    }
    if (info.hasSwap && !isSwapLike && info.rawType && info.rawType !== 'SWAP') {
      sigsToDemote.push({ signature: sig, rawType: info.rawType });
    }
  }

  // Step 4a: promote pass — INITIALIZE_ACCOUNT / CREATE_ACCOUNT → SWAP.
  const CHUNK = 1000;
  if (sigsToPromote.length > 0) {
    for (let i = 0; i < sigsToPromote.length; i += CHUNK) {
      const slice = sigsToPromote.slice(i, i + CHUNK);
      await db
        .update(transfers)
        .set({ type: 'SWAP' })
        .where(
          and(
            eq(transfers.userId, userId),
            inArray(transfers.signature, slice),
            inArray(transfers.type, ['INITIALIZE_ACCOUNT', 'CREATE_ACCOUNT']),
          ),
        );
    }
    console.log(`[sync] Promoted ${sigsToPromote.length} signatures to SWAP`);
  }

  // Step 4b: demote pass — SWAP → original Helius type. Group by raw
  // type so each UPDATE statement only touches one target type.
  if (sigsToDemote.length > 0) {
    const byRawType = new Map<string, string[]>();
    for (const { signature, rawType } of sigsToDemote) {
      const arr = byRawType.get(rawType) ?? [];
      arr.push(signature);
      byRawType.set(rawType, arr);
    }
    for (const [rawType, sigs] of byRawType) {
      for (let i = 0; i < sigs.length; i += CHUNK) {
        const slice = sigs.slice(i, i + CHUNK);
        await db
          .update(transfers)
          .set({ type: rawType })
          .where(
            and(
              eq(transfers.userId, userId),
              inArray(transfers.signature, slice),
              eq(transfers.type, 'SWAP'),
            ),
          );
      }
    }
    console.log(`[sync] Demoted ${sigsToDemote.length} one-sided fake-SWAP signatures`);
  }
}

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

async function markSynced(
  userId: string,
  walletId: string,
  lastSignature: string | null,
): Promise<void> {
  const db = getDb();
  await db
    .insert(syncStatus)
    .values({
      userId,
      walletId,
      status: 'synced',
      lastSignature,
      lastSyncedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [syncStatus.userId, syncStatus.walletId],
      set: {
        status: 'synced',
        lastSignature: sql`COALESCE(${lastSignature ?? sql`NULL`}, ${syncStatus.lastSignature})`,
        lastSyncedAt: new Date(),
        errorMessage: null,
        updatedAt: new Date(),
      },
    });

  await db.update(wallets).set({ lastSyncedAt: new Date() }).where(eq(wallets.id, walletId));
}
