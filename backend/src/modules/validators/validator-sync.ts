import { and, eq, inArray, isNull } from 'drizzle-orm';
import { getDb } from '../../db/db.js';
import { ataSyncCursors, transfers, validators, type ValidatorEpoch } from '../../db/schema.js';
import type { EnhancedTransaction } from '../../adapters/helius-types.js';
import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import { prefetchPrices } from '../../adapters/prices.js';
import { assertHeliusBudget, recordHeliusCredits } from '../../services/helius-budget.js';
import { clientLog } from '../../services/activity-log.js';
import { getSyncHeliusClient } from '../../services/sync.js';
import { INFLATION_FIRST_EPOCH, RECONCILE_TOLERANCE_LAMPORTS, SVT_FIRST_EPOCH, TRILLIUM_FIRST_EPOCH, WITHDRAWER_SIGNATURE_CAP, MEV_CLAIM_LOOKBACK_EPOCHS, ALPENGLOW_EPOCH, ADMISSION_TICKET_LAMPORTS, SLOTS_PER_EPOCH } from './constants.js';
import { voteWithdrawIxs } from '../../adapters/normalize.js';
import { discoverNewAtaSigs, type AtaDiscovery } from '../../adapters/ata-transfers.js';
import { absBig, epochStartSlot } from './epoch-math.js';
import { claimStatusAddress, tipClaimAmount, tipDistributionAddress } from './jito.js';
import {
  crossRefSignatures, epochStatsFor, epochsToProcess, getEpochRow, loadBundle, markSignaturesDropped, unseenSignatures, markBundleError, markBundleSynced,
  saveEpoch, upsertEpochSyntheticRows, windowNet, type ValidatorBundle,
} from './repo.js';
import { createValidatorRpc, type ValidatorRpc } from './rpc.js';
import { buildSyntheticRow } from './synthetic-rows.js';
import { fetchTrilliumEpoch, type TrilliumFetchResult } from './trillium.js';
import { fetchSvtEpoch } from './svt.js';
import { AnchorPendingError, identityEpoch, type IdentityEpochResult } from './identity-reconcile.js';
import { blockTimeNear } from './block-time.js';
import { ingestForBundle } from './ingest.js';
import { withValidatorLock } from './lock.js';
import { setSyncPhase } from './phase.js';

export interface ValidatorSyncDeps {
  rpc: ValidatorRpc;
  fetchTrillium: (epoch: number) => Promise<TrilliumFetchResult>;
  fetchSvt: (epoch: number) => Promise<TrilliumFetchResult>;
  getTransactionsBatch: (sigs: string[]) => Promise<EnhancedTransaction[]>;
  /** SOL USD price lookup for the given unix timestamps. */
  solPrice: (timestamps: number[]) => Promise<(ts: number) => number | null>;
  /** New signatures in the owner's token-account histories (core sync's ATA path), walking each ATA from its cursor. */
  discoverAtaSigs: (owner: string, knownSigs: ReadonlySet<string>, cursors: ReadonlyMap<string, string>) => Promise<AtaDiscovery>;
}

export function defaultValidatorSyncDeps(): ValidatorSyncDeps {
  return {
    rpc: createValidatorRpc(),
    fetchTrillium: (epoch) => fetchTrilliumEpoch(epoch),
    fetchSvt: (epoch) => fetchSvtEpoch(epoch),
    getTransactionsBatch: async (sigs) => {
      assertHeliusBudget();
      recordHeliusCredits(sigs.length);
      return getSyncHeliusClient().getTransactionsBatch(sigs);
    },
    solPrice: async (timestamps) => {
      const table = await prefetchPrices(timestamps.map((timestamp) => ({ mint: SOL_MINT_NORMALIZED, timestamp })), { bucketSeconds: 300 });
      return (ts) => table.get(SOL_MINT_NORMALIZED, ts);
    },
    discoverAtaSigs: async (owner, knownSigs, cursors) => {
      assertHeliusBudget();
      return discoverNewAtaSigs(owner, knownSigs, { cursors });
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

/**
 * The tx reduced to the claim itself: one SOL leg TDA → vote for the instruction's amount, no token legs, no events.
 * Whoever cranks the claim can bundle other transfers to the vote account into the same tx; those must not become
 * MEV income (they stay a residual). Helius reports no nativeTransfer for the program's lamport move anyway.
 */
function claimLegOnly(tx: EnhancedTransaction, tda: string, vote: string, amount: bigint): EnhancedTransaction {
  const voteData = { account: vote, nativeBalanceChange: Number(amount), tokenBalanceChanges: [] };
  return {
    ...tx,
    nativeTransfers: [{ fromUserAccount: tda, toUserAccount: vote, amount: Number(amount) }],
    tokenTransfers: [],
    accountData: [...(tx.accountData ?? []).filter((a) => a.account !== vote), voteData],
    events: {},
  };
}

/**
 * The validator's ClaimStatus PDA for `epoch` carries its own claim tx; ingest is dedup-idempotent. A tx counts only
 * if it holds the program's `claim` instruction for this PDA and vote account (see `tipClaimAmount`): the PDA's
 * signature list is append-only by anyone.
 */
async function ingestMevClaim(userId: string, b: ValidatorBundle, epoch: number, deps: ValidatorSyncDeps): Promise<{ inserted: number; lamports: bigint }> {
  const vote = b.vote.address;
  const tda = await tipDistributionAddress(vote, epoch);
  const claimStatus = await claimStatusAddress(vote, tda);
  const claimSigs = await deps.rpc.getSignatures(claimStatus);
  if (claimSigs.length === 0) return { inserted: 0, lamports: 0n };
  const claims: EnhancedTransaction[] = [];
  let lamports = 0n;
  for (const tx of await deps.getTransactionsBatch(claimSigs.map((s) => s.signature))) {
    const amount = tipClaimAmount(tx, claimStatus, vote);
    if (amount == null) continue;
    lamports += amount;
    claims.push(claimLegOnly(tx, tda, vote, amount));
  }
  if (claims.length === 0) return { inserted: 0, lamports: 0n };
  const inserted = await ingestForBundle(userId, b, claims, { voteOnly: true, forceType: 'MEV_COMMISSION' });
  // The claim pays for `epoch` but lands one or more epochs later: stamp the accounting epoch (also on rows ingested before the column existed).
  await getDb().update(transfers).set({ epoch })
    .where(and(eq(transfers.walletId, b.vote.id), eq(transfers.type, 'MEV_COMMISSION'), isNull(transfers.epoch), inArray(transfers.signature, claims.map((c) => c.signature))));
  return { inserted, lamports };
}

/** MEV claims ingested before `transfers.epoch` existed: recover the tip-distribution epoch from the TDA they were paid from. */
async function backfillMevEpochs(b: ValidatorBundle): Promise<number> {
  const db = getDb();
  const rows = await db.select({ id: transfers.id, from: transfers.fromAddress, slot: transfers.slot })
    .from(transfers)
    .where(and(eq(transfers.walletId, b.vote.id), eq(transfers.type, 'MEV_COMMISSION'), isNull(transfers.epoch)));
  let done = 0;
  for (const r of rows) {
    if (r.slot == null) continue;
    const landed = Math.floor(Number(r.slot) / SLOTS_PER_EPOCH);
    for (let e = landed; e >= Math.max(0, landed - MEV_CLAIM_LOOKBACK_EPOCHS); e--) {
      if ((await tipDistributionAddress(b.vote.address, e)) !== r.from) continue;
      await db.update(transfers).set({ epoch: e }).where(eq(transfers.id, r.id));
      done++;
      break;
    }
  }
  return done;
}

async function crossReference(userId: string, b: ValidatorBundle, deps: ValidatorSyncDeps): Promise<number> {
  const exclude = [b.vote.id, b.identity.id];
  const sigs = new Set<string>();
  for (const w of [b.vote, b.identity]) {
    for (const sig of await crossRefSignatures(userId, w.address, exclude, w.id)) sigs.add(sig);
  }
  const all = [...sigs];
  let inserted = 0;
  for (let i = 0; i < all.length; i += 100) {
    inserted += await ingestForBundle(userId, b, await deps.getTransactionsBatch(all.slice(i, i + 100)));
  }
  return inserted;
}

/**
 * The balance walk sees only SOL: an SPL token credit (a JitoSOL claim, an airdrop) leaves a rent-plus-fee footprint
 * inside every tolerance and is never scanned for. The wallet's token-account histories find those txs directly, with
 * the per-ATA cursors core sync keeps in `ata_sync_cursors`. A cursor advances only after its signatures are booked.
 */
async function ataDiscovery(userId: string, b: ValidatorBundle, deps: ValidatorSyncDeps): Promise<number> {
  const db = getDb();
  let inserted = 0;
  for (const w of [b.vote, b.identity]) {
    const cursorRows = await db.select({ ata: ataSyncCursors.ata, lastSignature: ataSyncCursors.lastSignature }).from(ataSyncCursors).where(eq(ataSyncCursors.walletId, w.id));
    const cursors = new Map(cursorRows.map((c) => [c.ata, c.lastSignature] as const));
    const found = await deps.discoverAtaSigs(w.address, new Set(), cursors);
    const todo = await unseenSignatures(w.id, found.signatures);
    for (let i = 0; i < todo.length; i += 100) {
      inserted += await ingestForBundle(userId, b, await deps.getTransactionsBatch(todo.slice(i, i + 100)));
    }
    for (const [ata, sig] of found.cursors) {
      await db.insert(ataSyncCursors).values({ walletId: w.id, ata, lastSignature: sig })
        .onConflictDoUpdate({ target: [ataSyncCursors.walletId, ataSyncCursors.ata], set: { lastSignature: sig, updatedAt: new Date() } });
    }
  }
  return inserted;
}

/**
 * Every vote Withdraw is signed by the withdraw authority, so its (usually short) history holds all
 * withdrawals that the epoch walk never pages. Skipped when the identity withdraws (its history is
 * the vote stream) or the history exceeds the cap; Find transactions still covers those.
 */
async function withdrawerDiscovery(userId: string, b: ValidatorBundle, deps: ValidatorSyncDeps): Promise<number> {
  const vote = b.vote.address;
  const withdrawer = await deps.rpc.getVoteWithdrawer(vote);
  if (!withdrawer || withdrawer === b.identity.address || withdrawer === vote) return 0;
  const { signatures, complete } = await deps.rpc.listSignatures(withdrawer, WITHDRAWER_SIGNATURE_CAP);
  if (!complete) {
    console.warn(`[validators] withdraw authority ${withdrawer} of ${vote} has more than ${WITHDRAWER_SIGNATURE_CAP} signatures; skipped`);
    return 0;
  }
  const todo = await unseenSignatures(b.vote.id, signatures.map((s) => s.signature));
  let inserted = 0;
  for (let i = 0; i < todo.length; i += 100) {
    const txs = await deps.getTransactionsBatch(todo.slice(i, i + 100));
    const withdrawals = txs.filter((tx) => voteWithdrawIxs(tx).some((w) => w.vote === vote));
    inserted += await ingestForBundle(userId, b, withdrawals);
    const kept = new Set(withdrawals.map((tx) => tx.signature));
    await markSignaturesDropped(userId, b.vote.id, txs.map((tx) => tx.signature).filter((s) => !kept.has(s)));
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
  const effectiveSlot = infl?.effectiveSlot ?? epochStartSlot(epoch + 1);
  // Resolved before any write: a missing time fails the epoch instead of misdating its rows.
  const voteTime = await blockTimeNear(deps.rpc, effectiveSlot);

  // 2. Jito MEV. Claim(k) lands during epoch k+1 or later, so the claims of the last few epochs are re-checked here.
  let mevLamports = 0n;
  for (let e = Math.max(0, epoch - MEV_CLAIM_LOOKBACK_EPOCHS); e <= epoch; e++) {
    const claim = await ingestMevClaim(userId, b, e, deps);
    inserted += claim.inserted;
    if (e === epoch) mevLamports = claim.lamports;
  }

  // 3. Historical block rewards / vote cost: SVT first, Trillium as fallback.
  let statsState: 'ok' | 'not_found' | 'unavailable' | 'not_covered' = 'not_covered';
  let stats: Awaited<ReturnType<typeof epochStatsFor>>['stats'] = null;
  if (epoch >= SVT_FIRST_EPOCH) {
    const sources = [{ name: 'svt' as const, fetch: deps.fetchSvt }, { name: 'trillium' as const, fetch: deps.fetchTrillium }];
    ({ state: statsState, stats } = await epochStatsFor(vote, epoch, sources));
  }

  // Vote fees barely move between epochs: a gap in the source repeats the previous epoch's fee rather than the balance
  // residual — until Alpenglow, after which there are no vote txs and a gap means zero.
  if (stats && stats.voteCostLamports == null) {
    if (epoch >= ALPENGLOW_EPOCH) stats = { ...stats, voteCostLamports: 0n };
    else if (prev?.voteCostLamports != null) stats = { ...stats, voteCostLamports: prev.voteCostLamports };
  }

  // 4. Identity side (Task 8).
  let ident: IdentityEpochResult;
  try {
    ident = await identityEpoch(userId, b, epoch, { isLastClosed: epoch === ctx.lastClosed, stats }, deps);
  } catch (err) {
    // No closing anchor yet for the last closed epoch: come back next sync; the bundle is not in error.
    if (!(err instanceof AnchorPendingError)) throw err;
    await saveEpoch({ validatorId: b.validator.id, epoch, status: 'retry', source: 'rpc' });
    await clientLog(userId, b.vote.id, { kind: 'validator_epoch_retry', epoch });
    return { status: 'retry', inserted };
  }
  inserted += ident.inserted;

  // 5. Synthetic rows.
  const price = await deps.solPrice([voteTime, ident.blockTime ?? voteTime]);
  const common = { userId, blockchain: b.vote.blockchain, epoch };
  // Amendment 19: the admission ticket for epoch+1 is debited at the boundary, inside this vote window.
  const ticket = epoch + 1 >= ALPENGLOW_EPOCH ? ADMISSION_TICKET_LAMPORTS : 0n;
  const desired = [
    buildSyntheticRow({ ...common, walletId: b.vote.id, walletAddress: vote, type: 'VALIDATOR_INFLATION', lamports: infl?.amount ?? 0n, slot: effectiveSlot, blockTime: new Date(voteTime * 1000), priceUsd: price(voteTime) }),
    buildSyntheticRow({ ...common, walletId: b.vote.id, walletAddress: vote, type: 'VALIDATOR_ADMISSION_TICKET', lamports: -ticket, slot: effectiveSlot, blockTime: new Date(voteTime * 1000), priceUsd: price(voteTime) }),
    ...ident.rows(price),
  ];

  // 6. Vote reconciliation (amendment 8): window (eff(epoch−1), eff(epoch)].
  let voteResidual: bigint | null = null;
  if (infl && prev?.voteBalanceAfter != null && prev.voteEffectiveSlot != null) {
    const realNet = await windowNet(b.vote.id, prev.voteEffectiveSlot + 1, effectiveSlot);
    voteResidual = infl.postBalance - prev.voteBalanceAfter - infl.amount - realNet + ticket;
    if (absBig(voteResidual) > RECONCILE_TOLERANCE_LAMPORTS) {
      desired.push(buildSyntheticRow({ ...common, walletId: b.vote.id, walletAddress: vote, type: 'VALIDATOR_UNRECONCILED', lamports: voteResidual, slot: effectiveSlot, blockTime: new Date(voteTime * 1000), priceUsd: price(voteTime) }));
      await clientLog(userId, b.vote.id, { kind: 'validator_epoch_unreconciled', epoch, amountSol: Number(voteResidual) / 1e9 });
    }
  }
  if (ident.unreconciled != null && ident.unreconciled !== 0n) {
    await clientLog(userId, b.identity.id, { kind: 'validator_epoch_unreconciled', epoch, amountSol: Number(ident.unreconciled) / 1e9 });
  }
  inserted += await upsertEpochSyntheticRows([b.vote.id, b.identity.id], epoch, desired.filter((r): r is NonNullable<typeof r> => r !== null));

  // A source that is down, or a recent epoch not yet published, is retried; an old epoch nobody has stays partial.
  const statsPending = statsState === 'unavailable' || (statsState === 'not_found' && epoch >= TRILLIUM_FIRST_EPOCH);
  const status: ValidatorEpoch['status'] =
    epoch !== ctx.lastClosed && statsPending ? 'retry' : ident.complete ? 'done' : 'partial';
  if (status === 'retry') await clientLog(userId, b.vote.id, { kind: 'validator_epoch_retry', epoch });
  await saveEpoch({
    validatorId: b.validator.id,
    epoch,
    status,
    source: epoch === ctx.lastClosed ? 'rpc' : stats ? stats.source : 'rpc',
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
  return withValidatorLock(validatorId, () => validatorSyncLocked(userId, validatorId, deps));
}

async function validatorSyncLocked(
  userId: string,
  validatorId: string,
  deps: ValidatorSyncDeps,
): Promise<{ inserted: number; total: number }> {
  const b = await loadBundle(userId, validatorId);
  if (!b) throw new Error(`Validator ${validatorId} not found for user ${userId}`);
  try {
    return await syncBundle(userId, b, deps);
  } catch (err) {
    // The queue flags only the dispatched wallet; the sibling would otherwise stay 'syncing' forever.
    await markBundleError(userId, [b.vote.id, b.identity.id], 'Validator sync failed; will retry on next sync').catch(() => {});
    throw err;
  } finally {
    setSyncPhase(validatorId, null);
  }
}

async function syncBundle(userId: string, b: ValidatorBundle, deps: ValidatorSyncDeps): Promise<{ inserted: number; total: number }> {
  const validatorId = b.validator.id;
  setSyncPhase(validatorId, 'mev-backfill');
  await backfillMevEpochs(b);
  assertHeliusBudget();

  const { epoch: current } = await deps.rpc.getEpochInfo();
  const lastClosed = current - 1;
  let startEpoch = b.validator.firstEpoch;
  if (startEpoch == null) {
    setSyncPhase(validatorId, 'first-epoch');
    startEpoch = await findStartEpoch(deps.rpc, b.vote.address, lastClosed);
    await getDb().update(validators).set({ firstEpoch: startEpoch }).where(eq(validators.id, validatorId));
  }

  // Before the todo list: cross-referenced rows may reopen settled epochs.
  setSyncPhase(validatorId, 'cross-reference');
  let inserted = await crossReference(userId, b, deps);
  setSyncPhase(validatorId, 'withdrawals');
  inserted += await withdrawerDiscovery(userId, b, deps);
  setSyncPhase(validatorId, 'token-accounts');
  inserted += await ataDiscovery(userId, b, deps);
  const seen = new Set<number>();
  let processed = 0;
  let failedEpoch: number | null = null;
  // Scans inside an epoch can reopen an earlier settled one; each epoch runs at most once per sync.
  while (failedEpoch === null) {
    const todo = (await epochsToProcess(validatorId, startEpoch, lastClosed)).filter((e) => !seen.has(e));
    if (todo.length === 0) break;
    for (const epoch of todo) {
      seen.add(epoch);
      setSyncPhase(validatorId, `epoch:${epoch}`);
      assertHeliusBudget();
      try {
        inserted += (await processEpoch(userId, b, epoch, { lastClosed, startEpoch }, deps)).inserted;
        processed++;
      } catch (err) {
        console.error(`[validators] epoch ${epoch} failed for ${validatorId}:`, err);
        await saveEpoch({ validatorId, epoch, status: 'error', source: 'rpc' });
        // Epoch e+1 reconciles against e's balance, so nothing after a failed epoch may settle before it.
        failedEpoch = epoch;
        break;
      }
    }
  }

  const walletIds = [b.vote.id, b.identity.id];
  if (failedEpoch === null) await markBundleSynced(userId, walletIds);
  else await markBundleError(userId, walletIds, `Validator epoch ${failedEpoch} could not be processed; will retry on next sync`);
  await clientLog(userId, b.vote.id, { kind: 'validator_sync_completed', epochsProcessed: processed, newTransfers: inserted });
  return { inserted, total: inserted };
}
