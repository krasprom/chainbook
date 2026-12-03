import { and, eq, gte, inArray, like, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import {
  syncStatus, transfers, validatorEpochStats, validatorEpochs, validators, walletDroppedSigs, wallets,
  type Validator, type ValidatorEpoch, type Wallet,
} from '../../db/schema.js';
import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import { SLOTS_PER_EPOCH } from './constants.js';
import { epochStartSlot } from './epoch-math.js';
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

export type StatsSourceName = 'svt' | 'trillium';
export interface StatsSource {
  name: StatsSourceName;
  fetch: (epoch: number) => Promise<TrilliumFetchResult>;
}
export type EpochStats = TrilliumRow & { source: StatsSourceName };

async function cachedSources(epoch: number): Promise<Set<string>> {
  const rows = await getDb().selectDistinct({ s: validatorEpochStats.source }).from(validatorEpochStats).where(eq(validatorEpochStats.epoch, epoch));
  return new Set(rows.map((r) => r.s));
}

async function fillFrom(epoch: number, src: StatsSource): Promise<TrilliumFetchResult['kind']> {
  const r = await src.fetch(epoch);
  if (r.kind !== 'ok') return r.kind;
  const rows = r.rows.filter((x) => x.epoch === epoch);
  for (let i = 0; i < rows.length; i += 500) {
    await getDb()
      .insert(validatorEpochStats)
      .values(rows.slice(i, i + 500).map((x) => ({
        voteAddress: x.voteAddress, epoch: x.epoch, identityAddress: x.identityAddress,
        blockRewardLamports: x.blockRewardLamports, voteCostLamports: x.voteCostLamports,
        mevToValidatorLamports: x.mevToValidatorLamports, inflationLamports: x.inflationLamports, source: src.name,
      })))
      .onConflictDoNothing();
  }
  return 'ok';
}

/** Cache a whole epoch from the first source that has it (sources in priority order). */
export async function ensureEpochStats(epoch: number, sources: StatsSource[]): Promise<'ok' | 'not_found' | 'unavailable'> {
  if ((await cachedSources(epoch)).size > 0) return 'ok';
  let unavailable = false;
  for (const src of sources) {
    const k = await fillFrom(epoch, src);
    if (k === 'ok') return 'ok';
    if (k === 'unavailable') unavailable = true;
  }
  return unavailable ? 'unavailable' : 'not_found';
}

/**
 * Stats of one validator for an epoch. A source can list the epoch but miss this
 * validator (SVT omits some), so the remaining sources fill the gap once each.
 */
export async function epochStatsFor(vote: string, epoch: number, sources: StatsSource[]): Promise<{ state: 'ok' | 'not_found' | 'unavailable'; stats: EpochStats | null }> {
  const state = await ensureEpochStats(epoch, sources);
  if (state !== 'ok') return { state, stats: null };
  let stats = await getEpochStats(vote, epoch);
  if (stats) return { state, stats };
  const have = await cachedSources(epoch);
  for (const src of sources) {
    if (have.has(src.name)) continue;
    if ((await fillFrom(epoch, src)) === 'ok' && (stats = await getEpochStats(vote, epoch))) break;
  }
  return { state, stats };
}

export async function getEpochStats(vote: string, epoch: number): Promise<EpochStats | null> {
  const [r] = await getDb().select().from(validatorEpochStats).where(and(eq(validatorEpochStats.voteAddress, vote), eq(validatorEpochStats.epoch, epoch)));
  return r
    ? { epoch: r.epoch, voteAddress: r.voteAddress, identityAddress: r.identityAddress, blockRewardLamports: r.blockRewardLamports, voteCostLamports: r.voteCostLamports, mevToValidatorLamports: r.mevToValidatorLamports, inflationLamports: r.inflationLamports, source: r.source as StatsSourceName }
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

/** Signatures neither booked on the wallet nor already known to produce nothing for it. */
export async function unseenSignatures(walletId: string, sigs: string[]): Promise<string[]> {
  if (sigs.length === 0) return [];
  const db = getDb();
  const known = new Set<string>();
  for (let i = 0; i < sigs.length; i += 1000) {
    const chunk = sigs.slice(i, i + 1000);
    const booked = await db.selectDistinct({ s: transfers.signature }).from(transfers).where(and(eq(transfers.walletId, walletId), inArray(transfers.signature, chunk)));
    const dropped = await db.select({ s: walletDroppedSigs.signature }).from(walletDroppedSigs).where(and(eq(walletDroppedSigs.walletId, walletId), inArray(walletDroppedSigs.signature, chunk)));
    for (const r of [...booked, ...dropped]) known.add(r.s);
  }
  return sigs.filter((s) => !known.has(s));
}

/** Negative cache: fetched and found irrelevant for the wallet, so later syncs skip them. */
export async function markSignaturesDropped(userId: string, walletId: string, sigs: string[]): Promise<void> {
  for (let i = 0; i < sigs.length; i += 500) {
    await getDb().insert(walletDroppedSigs).values(sigs.slice(i, i + 500).map((signature) => ({ userId, walletId, signature }))).onConflictDoNothing();
  }
}

/** Epoch k of a vote-wallet slot: the vote window (eff(k−1), eff(k)], eff defaulting to the next epoch's start like processEpoch. */
export function voteEpochOfSlot(slot: number, eff: (epoch: number) => number): number {
  const k = Math.floor(slot / SLOTS_PER_EPOCH);
  if (slot <= eff(k - 1)) return k - 1;
  return slot <= eff(k) ? k : k + 1;
}

/** Real rows landing in a settled epoch change its windows: reopen it as 'retry' so it is reconciled again. */
export async function reopenSettledEpochs(validatorId: string, slots: { vote: number[]; identity: number[] }): Promise<number[]> {
  if (slots.vote.length === 0 && slots.identity.length === 0) return [];
  const db = getDb();
  const rows = await db
    .select({ epoch: validatorEpochs.epoch, voteEffectiveSlot: validatorEpochs.voteEffectiveSlot })
    .from(validatorEpochs)
    .where(eq(validatorEpochs.validatorId, validatorId));
  const effBy = new Map(rows.map((r) => [r.epoch, r.voteEffectiveSlot]));
  const eff = (e: number) => effBy.get(e) ?? epochStartSlot(e + 1);
  const epochs = new Set<number>();
  for (const s of slots.vote) epochs.add(voteEpochOfSlot(s, eff));
  for (const s of slots.identity) epochs.add(Math.floor(s / SLOTS_PER_EPOCH));
  const reopened = await db
    .update(validatorEpochs)
    .set({ status: 'retry' })
    .where(and(eq(validatorEpochs.validatorId, validatorId), inArray(validatorEpochs.epoch, [...epochs]), inArray(validatorEpochs.status, ['done', 'partial'])))
    .returning({ epoch: validatorEpochs.epoch });
  return reopened.map((r) => r.epoch);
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

export async function markBundleError(userId: string, walletIds: string[], message: string): Promise<void> {
  const db = getDb();
  const now = new Date();
  for (const walletId of walletIds) {
    await db
      .insert(syncStatus)
      .values({ userId, walletId, status: 'error', errorMessage: message })
      .onConflictDoUpdate({ target: [syncStatus.userId, syncStatus.walletId], set: { status: 'error', errorMessage: message, updatedAt: now } });
  }
}

/** Rebuild from scratch: drop epoch state + every transfer of both wallets. */
export async function resetValidator(validatorId: string): Promise<void> {
  const db = getDb();
  const ids = (await db.select({ id: wallets.id }).from(wallets).where(eq(wallets.validatorId, validatorId))).map((w) => w.id);
  await db.delete(validatorEpochs).where(eq(validatorEpochs.validatorId, validatorId));
  if (ids.length > 0) await db.delete(transfers).where(inArray(transfers.walletId, ids));
  await db.update(validators).set({ firstEpoch: null }).where(eq(validators.id, validatorId));
}
