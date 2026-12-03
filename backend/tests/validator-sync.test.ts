import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, validators, validatorEpochs, transfers, categoryAssignments, categories, categoryTrees, appLogs, syncStatus, ataSyncCursors } from '../src/db/schema.js';
import { validatorSync, findStartEpoch, type ValidatorSyncDeps } from '../src/modules/validators/validator-sync.js';
import { getSyncPhase } from '../src/modules/validators/phase.js';
import type { ValidatorRpc, ScannedTx } from '../src/modules/validators/rpc.js';
import { voteEpochOfSlot } from '../src/modules/validators/repo.js';
import { ingestEnhancedTransactions } from '../src/services/sync.js';
import { extract } from '../src/services/tax-export/extract.js';
import { claimStatusAddress, tipDistributionAddress } from '../src/modules/validators/jito.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';
import { prewarmEpochStats } from '../src/modules/validators/prewarm-cli.js';
import { JITO_TIP_DISTRIBUTION_PROGRAM } from '../src/modules/validators/constants.js';
import bs58 from 'bs58';

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
const BOT = 'EG2ziPBR4uc9MzCLxBmnrE7cozKZV8DTvVSxPWXiQ8vh';
const SOL = 1_000_000_000n;

/** fakeRpc with explicit per-epoch vote postBalances (inflation is always 1 SOL). */
function balanceRpc(current: number, post: Record<number, bigint>): ValidatorRpc {
  return {
    ...fakeRpc(current, Math.min(...Object.keys(post).map(Number))),
    getInflationReward: async (_v, e) => (post[e] == null ? null : { amount: SOL, postBalance: post[e]!, effectiveSlot: (e + 1) * 432_000 }),
  };
}

function claimIxData(amount: number): string {
  const d = new Uint8Array(8 + 1 + 8 + 32);
  d.set([62, 198, 214, 193, 213, 159, 108, 210], 0);
  d[8] = 255;
  new DataView(d.buffer).setBigUint64(9, BigInt(amount), true);
  return bs58.encode(d);
}

/**
 * A tx that credits the vote account by `lamports`. With `claimStatus` it carries the Jito `claim` instruction for
 * `claimed` lamports (default: all of them); without it, it merely lists the PDA and moves SOL from a bot.
 */
function claimTx(signature: string, slot: number, lamports: number, claimStatus?: string, claimed = lamports): EnhancedTransaction {
  const instructions = claimStatus
    ? [{ programId: JITO_TIP_DISTRIBUTION_PROGRAM, accounts: ['Cfg', 'Tda', claimStatus, VOTE, BOT, '11111111111111111111111111111111'], data: claimIxData(claimed), innerInstructions: [] }]
    : [];
  return {
    description: '', type: 'UNKNOWN', source: 'UNKNOWN', fee: 5000, feePayer: BOT, signature, slot, timestamp: 1_800_000_000,
    nativeTransfers: [{ fromUserAccount: BOT, toUserAccount: VOTE, amount: lamports }],
    tokenTransfers: [], accountData: [{ account: VOTE, nativeBalanceChange: lamports, tokenBalanceChanges: [] }],
    transactionError: null, instructions, events: {},
  } as unknown as EnhancedTransaction;
}

function fakeRpc(current: number, firstEpoch: number): ValidatorRpc {
  return {
    getEpochInfo: async () => ({ epoch: current, absoluteSlot: current * 432_000 + 5 }),
    getInflationReward: async (_v, e) => (e < firstEpoch ? null : { amount: 1_000_000_000n, postBalance: 2_000_000_000n + BigInt(e - firstEpoch) * 1_000_000_000n, effectiveSlot: (e + 1) * 432_000 }),
    getSlotLeaders: async () => [],
    getBlockReward: async () => null,
    getBlockTime: async (slot) => 1_700_000_000 + Math.floor(slot / 2.5),
    // Identity votes every slot at a steady balance: anchors exist, nothing to scan.
    getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: 5n * SOL }),
    scanAddressTxs: async function* () { /* none */ },
    getSignatures: async () => [],
    getVoteWithdrawer: async () => null,
    listSignatures: async () => ({ signatures: [], complete: true }),
  };
}

function deps(
  rpc: ValidatorRpc,
  trillium: ValidatorSyncDeps['fetchTrillium'] = async () => ({ kind: 'not_found' }),
  svt: ValidatorSyncDeps['fetchSvt'] = async () => ({ kind: 'not_found' }),
): ValidatorSyncDeps {
  return { rpc, fetchTrillium: trillium, fetchSvt: svt, getTransactionsBatch: async () => [], solPrice: async () => () => 150, discoverAtaSigs: async () => ({ signatures: [], cursors: new Map() }) };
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
    await validatorSync(userId, validatorId, deps(fakeRpc(303, 300)));
    const rows = await getDb().select().from(transfers);
    expect(rows.map((r) => r.signature).sort()).toEqual([300, 301, 302].map((e) => `epoch:${e}:VALIDATOR_INFLATION:${VOTE}`));
    expect(rows.every((r) => r.direction === 'in' && r.amountRaw === '1000000000' && r.source === 'validator_epoch')).toBe(true);
    expect(rows.find((r) => r.signature === `epoch:300:VALIDATOR_INFLATION:${VOTE}`)!.slot).toBe(String(301 * 432_000));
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

  it('Trillium not_found for a covered epoch is retry (published with a delay), and logged', async () => {
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000)));
    const st = await getDb().select().from(validatorEpochs);
    expect(st.filter((e) => e.epoch < 1002).map((e) => e.status)).toEqual(['retry', 'retry']);
    expect(st.find((e) => e.epoch === 1002)!.status).toBe('done');
    const logs = await getDb().select().from(appLogs).where(eq(appLogs.eventKind, 'validator_epoch_retry'));
    expect(logs).toHaveLength(2);
  });

  it('never dates a synthetic row with "now": no block time near effectiveSlot → epoch error, no rows', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rpc = { ...fakeRpc(503, 500), getBlockTime: async () => null };
    await validatorSync(userId, validatorId, deps(rpc));
    errSpy.mockRestore();
    expect(await getDb().select().from(transfers)).toHaveLength(0);
    const st = await getDb().select().from(validatorEpochs);
    expect(st.map((e) => [e.epoch, e.status])).toEqual([[500, 'error']]);
  });

  it('uses the first block time within 20 slots after a skipped effectiveSlot', async () => {
    const base = fakeRpc(503, 500);
    const rpc = { ...base, getBlockTime: async (slot: number) => (slot % 432_000 < 3 ? null : base.getBlockTime(slot)) };
    await validatorSync(userId, validatorId, deps(rpc));
    const [row] = await getDb().select().from(transfers).where(eq(transfers.signature, `epoch:500:VALIDATOR_INFLATION:${VOTE}`));
    expect(row!.blockTime.getTime()).toBe((1_700_000_000 + Math.floor((501 * 432_000 + 3) / 2.5)) * 1000);
    expect(row!.slot).toBe(String(501 * 432_000));
  });

  it('ingests the previous epoch\'s MEV claim that lands late, so the vote window reconciles to 0', async () => {
    const claim501 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 501));
    let claim501Lookups = 0;
    const mev = 500_000_000;
    // Claim(501) executes during epoch 502: invisible when epoch 501 is processed, visible for 502.
    const rpc: ValidatorRpc = {
      ...balanceRpc(503, { 500: 2n * SOL, 501: 3n * SOL, 502: 4n * SOL + BigInt(mev) }),
      getSignatures: async (addr) => (addr === claim501 && ++claim501Lookups >= 2 ? [{ signature: 'CLAIM501', slot: 502 * 432_000 + 1000 }] : []),
    };
    const d = { ...deps(rpc), getTransactionsBatch: async (sigs: string[]) => sigs.map((sig) => claimTx(sig, 502 * 432_000 + 1000, mev, claim501)) };
    await validatorSync(userId, validatorId, d);
    const [claim] = await getDb().select().from(transfers).where(eq(transfers.signature, 'CLAIM501'));
    expect(claim).toMatchObject({ type: 'MEV_COMMISSION', direction: 'in', amountRaw: String(mev), epoch: 501 });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const [e502] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 502));
    expect(e502!.voteResidualLamports).toBe(0n);
  });

  it('books a claim cranked two epochs after its tip-distribution epoch', async () => {
    const claim500 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 500));
    let lookups = 0;
    const mev = 500_000_000;
    // Claim(500) executes during epoch 502: invisible while 500 and 501 are processed (two lookups), visible from the third.
    const rpc: ValidatorRpc = {
      ...balanceRpc(503, { 500: 2n * SOL, 501: 3n * SOL, 502: 4n * SOL + BigInt(mev) }),
      getSignatures: async (addr) => (addr === claim500 && ++lookups >= 3 ? [{ signature: 'CLAIM500', slot: 502 * 432_000 + 1000 }] : []),
    };
    const d = { ...deps(rpc), getTransactionsBatch: async (sigs: string[]) => sigs.map((sig) => claimTx(sig, 502 * 432_000 + 1000, mev, claim500)) };
    await validatorSync(userId, validatorId, d);
    const [claim] = await getDb().select().from(transfers).where(eq(transfers.signature, 'CLAIM500'));
    expect(claim).toMatchObject({ type: 'MEV_COMMISSION', direction: 'in', amountRaw: String(mev), epoch: 500 });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
  });

  it('stamps the tip-distribution epoch on MEV rows ingested before the column existed', async () => {
    const [vote] = await getDb().select().from(wallets).where(eq(wallets.address, VOTE));
    await getDb().insert(transfers).values({
      userId, walletId: vote!.id, signature: 'LEGACY500', blockTime: new Date(1_800_000_000_000), direction: 'in',
      fromAddress: await tipDistributionAddress(VOTE, 500), toAddress: VOTE, mint: 'So11111111111111111111111111111111111111111',
      amount: '0.5', amountRaw: '500000000', decimals: 9, type: 'MEV_COMMISSION', slot: String(502 * 432_000 + 1000),
    });
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const [row] = await getDb().select().from(transfers).where(eq(transfers.signature, 'LEGACY500'));
    expect(row!.epoch).toBe(500);
  });

  it('stops at the first failed epoch, flags the wallets, and resumes there next run', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await getDb().update(validators).set({ firstEpoch: 300 }).where(eq(validators.id, validatorId));
    const healthy = fakeRpc(303, 300);
    const broken: ValidatorRpc = { ...healthy, getInflationReward: async (v, e) => (e === 301 ? Promise.reject(new Error('rpc down')) : healthy.getInflationReward(v, e)) };
    await validatorSync(userId, validatorId, deps(broken));
    errSpy.mockRestore();
    let st = await getDb().select().from(validatorEpochs);
    expect(st.map((e) => [e.epoch, e.status]).sort()).toEqual([[300, 'partial'], [301, 'error']]);
    const [vs] = await getDb().select().from(syncStatus).innerJoin(wallets, eq(syncStatus.walletId, wallets.id)).where(eq(wallets.kind, 'validator_vote'));
    expect(vs!.sync_status.status).toBe('error');
    expect(vs!.sync_status.errorMessage).toBe('Validator epoch 301 could not be processed; will retry on next sync');
    const [done] = await getDb().select().from(appLogs).where(eq(appLogs.eventKind, 'validator_sync_completed'));
    expect(done!.message).toContain('1 epochs processed');

    await validatorSync(userId, validatorId, deps(healthy));
    st = await getDb().select().from(validatorEpochs);
    expect(st.map((e) => [e.epoch, e.status]).sort()).toEqual([[300, 'partial'], [301, 'partial'], [302, 'partial']]);
    expect(st.find((e) => e.epoch === 302)!.voteResidualLamports).toBe(0n);
    const statuses = await getDb().select().from(syncStatus);
    expect(statuses.map((r) => r.status)).toEqual(['synced', 'synced']);
  });

  it('missing identity anchor on the last closed epoch → epoch waits as retry, no rows, bundle stays synced', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = fakeRpc(1001, 1000);
    // Alpenglow: no vote txs, so nothing from the identity has landed in epoch 1001 yet.
    const rpc: ValidatorRpc = { ...base, getFirstTxAtOrAfter: async (a, slot) => (slot === 1001 * 432_000 ? null : base.getFirstTxAtOrAfter(a, slot)) };
    await validatorSync(userId, validatorId, deps(rpc));
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
    expect(await getDb().select().from(transfers)).toHaveLength(0);
    const st = await getDb().select().from(validatorEpochs);
    expect(st.map((e) => [e.epoch, e.status])).toEqual([[1000, 'retry']]);
    const ss = await getDb().select().from(syncStatus);
    expect(ss.map((x) => x.status)).toEqual(['synced', 'synced']);
  });

  it('books the Alpenglow admission ticket (0.8 SOL per epoch from the vote account) from window 1063 on, and the window reconciles', async () => {
    await getDb().update(validators).set({ firstEpoch: 1062 }).where(eq(validators.id, validatorId));
    // Inflation 1 SOL per epoch, ticket 0.8 SOL at each boundary from 1063→1064: the vote balance grows by 0.2 SOL per window.
    await validatorSync(userId, validatorId, deps(balanceRpc(1065, { 1062: 10n * SOL, 1063: 10_200_000_000n, 1064: 10_400_000_000n })));
    const tickets = await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_ADMISSION_TICKET'));
    const [vote] = await getDb().select().from(wallets).where(eq(wallets.address, VOTE));
    expect(tickets.map((t) => [t.signature, t.walletId, t.direction, t.amountRaw, t.slot]).sort()).toEqual([
      [`epoch:1063:VALIDATOR_ADMISSION_TICKET:${VOTE}`, vote!.id, 'out', '800000000', String(1064 * 432_000)],
      [`epoch:1064:VALIDATOR_ADMISSION_TICKET:${VOTE}`, vote!.id, 'out', '800000000', String(1065 * 432_000)],
    ]);
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const st = await getDb().select().from(validatorEpochs);
    expect(st.find((e) => e.epoch === 1063)!.voteResidualLamports).toBe(0n);
    expect(st.find((e) => e.epoch === 1064)!.voteResidualLamports).toBe(0n);
  });

  it('books a vote residual beyond tolerance as one VALIDATOR_UNRECONCILED row and logs it', async () => {
    // Epoch 501 balance grew by inflation − 2 SOL with no real rows in its window.
    await validatorSync(userId, validatorId, deps(balanceRpc(503, { 500: 2n * SOL, 501: 1n * SOL, 502: 2n * SOL })));
    const rows = await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'));
    expect(rows).toHaveLength(1);
    const [vote] = await getDb().select().from(wallets).where(eq(wallets.address, VOTE));
    expect(rows[0]).toMatchObject({ signature: `epoch:501:VALIDATOR_UNRECONCILED:${VOTE}`, walletId: vote!.id, direction: 'out', amountRaw: String(2n * SOL), slot: String(502 * 432_000) });
    const [e501] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 501));
    expect(e501!.voteResidualLamports).toBe(-2n * SOL);
    const logs = await getDb().select().from(appLogs).where(eq(appLogs.eventKind, 'validator_epoch_unreconciled'));
    expect(logs.map((l) => l.message)).toEqual(['Epoch 501: -2.0000 SOL could not be matched to transactions — use “Find transactions” on that row']);
  });

  it('a vote residual within 0.01 SOL books no row', async () => {
    await validatorSync(userId, validatorId, deps(balanceRpc(503, { 500: 2n * SOL, 501: 3n * SOL - 10_000_000n, 502: 4n * SOL - 10_000_000n })));
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const [e501] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 501));
    expect(e501!.voteResidualLamports).toBe(-10_000_000n);
    expect(await getDb().select().from(appLogs).where(eq(appLogs.eventKind, 'validator_epoch_unreconciled'))).toHaveLength(0);
  });

  it('re-processing keeps synthetic row ids (categories survive)', async () => {
    const db = getDb();
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const [row] = await db.select().from(transfers).where(eq(transfers.signature, `epoch:501:VALIDATOR_INFLATION:${VOTE}`));
    const [tree] = await db.insert(categoryTrees).values({ userId, name: 'T', treeType: 'custom' }).returning();
    const [cat] = await db.insert(categories).values({ treeId: tree!.id, name: 'Income' }).returning();
    await db.insert(categoryAssignments).values({ transferId: row!.id, categoryId: cat!.id });
    await db.update(validatorEpochs).set({ status: 'retry' }).where(eq(validatorEpochs.epoch, 501));
    await validatorSync(userId, validatorId, deps(fakeRpc(503, 500)));
    const [after] = await db.select().from(transfers).where(eq(transfers.signature, `epoch:501:VALIDATOR_INFLATION:${VOTE}`));
    expect(after!.id).toBe(row!.id);
    expect(await db.select().from(categoryAssignments)).toHaveLength(1);
  });
});

function solTx(signature: string, slot: number, from: string, to: string, lamports: number, feePayer = IDENT): EnhancedTransaction {
  return {
    description: '', type: 'TRANSFER', source: 'SYSTEM_PROGRAM', fee: 5000, feePayer, signature, slot, timestamp: 1_800_000_000,
    nativeTransfers: [{ fromUserAccount: from, toUserAccount: to, amount: lamports }],
    tokenTransfers: [], accountData: [], transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;
}

describe('validatorSync — epoch stats sources', () => {
  const statsRow = (e: number, vote: string, voteCost: bigint) => ({ epoch: e, voteAddress: vote, identityAddress: IDENT, blockRewardLamports: SOL, voteCostLamports: voteCost, mevToValidatorLamports: 0n, inflationLamports: SOL });

  it('SVT settles epochs before Trillium coverage: block rewards and vote fees booked, status done, source svt', async () => {
    const svt = vi.fn<ValidatorSyncDeps['fetchSvt']>(async (e) => ({ kind: 'ok', rows: [statsRow(e, VOTE, SOL)] }));
    await validatorSync(userId, validatorId, deps(fakeRpc(403, 400), undefined, svt));
    const st = await getDb().select().from(validatorEpochs);
    expect(st.filter((e) => e.epoch < 402).map((e) => [e.epoch, e.status, e.source])).toEqual([[400, 'done', 'svt'], [401, 'done', 'svt']]);
    const fees = await getDb().select().from(transfers).where(eq(transfers.type, 'VOTE_FEES'));
    expect(fees.filter((r) => r.signature.startsWith('epoch:400:')).map((r) => r.amountRaw)).toEqual([String(SOL)]);
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
  });

  it('after Alpenglow a missing SVT vote cost means zero, not the previous epoch\'s fee', async () => {
    await getDb().update(validators).set({ firstEpoch: 1064 }).where(eq(validators.id, validatorId));
    const base = fakeRpc(1067, 1064);
    // Identity grows by exactly the stats block reward (1 SOL) per epoch: nothing to fold anywhere.
    const rpc: ValidatorRpc = { ...base, getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: 5n * SOL + BigInt(Math.floor(slot / 432_000) - 1064) * SOL }) };
    const svt = vi.fn<ValidatorSyncDeps['fetchSvt']>(async (e) => ({ kind: 'ok', rows: [{ ...statsRow(e, VOTE, SOL), voteCostLamports: e === 1064 ? 24_000_000n : null }] }));
    await validatorSync(userId, validatorId, deps(rpc, undefined, svt));
    const [ident] = await getDb().select().from(wallets).where(eq(wallets.address, IDENT));
    const rows = await getDb().select().from(transfers).where(eq(transfers.walletId, ident!.id));
    const e1065 = rows.filter((r) => r.signature.startsWith('epoch:1065:')).map((r) => [r.type, r.amountRaw]);
    expect(e1065).toEqual([['BLOCK_REWARD', String(SOL)]]);
  });

  it('prefers SVT over Trillium: Trillium is not fetched when SVT has the validator', async () => {
    const svt = vi.fn<ValidatorSyncDeps['fetchSvt']>(async (e) => ({ kind: 'ok', rows: [statsRow(e, VOTE, SOL)] }));
    const trillium = vi.fn<ValidatorSyncDeps['fetchTrillium']>(async (e) => ({ kind: 'ok', rows: [statsRow(e, VOTE, 2n * SOL)] }));
    await validatorSync(userId, validatorId, deps(fakeRpc(1002, 1000), trillium, svt));
    expect(trillium).not.toHaveBeenCalled();
    expect((await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 1000)))[0]).toMatchObject({ source: 'svt', voteCostLamports: SOL });
  });

  it('a missing vote cost carries the previous epoch fee forward instead of deriving it from the balance', async () => {
    const svt = vi.fn<ValidatorSyncDeps['fetchSvt']>(async (e) => ({ kind: 'ok', rows: [e === 1000 ? statsRow(e, VOTE, SOL) : { ...statsRow(e, VOTE, SOL), voteCostLamports: null, blockRewardLamports: 3n * SOL / 2n }] }));
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000), undefined, svt));
    const fees = await getDb().select().from(transfers).where(eq(transfers.type, 'VOTE_FEES'));
    expect(fees.find((r) => r.signature.startsWith('epoch:1001:'))!.amountRaw).toBe(String(SOL));
  });

  it('falls back to Trillium for a validator SVT does not list, and when SVT is down', async () => {
    const svt = vi.fn<ValidatorSyncDeps['fetchSvt']>(async (e) => (e === 1000 ? { kind: 'ok', rows: [statsRow(e, BOT, SOL)] } : { kind: 'unavailable', error: 'down' }));
    const trillium = vi.fn<ValidatorSyncDeps['fetchTrillium']>(async (e) => ({ kind: 'ok', rows: [statsRow(e, VOTE, 2n * SOL)] }));
    await validatorSync(userId, validatorId, deps(fakeRpc(1003, 1000), trillium, svt));
    const st = await getDb().select().from(validatorEpochs);
    expect(st.filter((e) => e.epoch < 1002).map((e) => [e.epoch, e.status, e.source, e.voteCostLamports])).toEqual([[1000, 'done', 'trillium', 2n * SOL], [1001, 'done', 'trillium', 2n * SOL]]);
  });
});

describe('validatorSync — bundle-wide ingestion', () => {
  const E = 1000;
  const S = E * 432_000;
  const NEXT = (E + 1) * 432_000;
  const walletId = async (address: string) => (await getDb().select().from(wallets).where(eq(wallets.address, address)))[0]!.id;

  /** E is the last closed epoch; the identity jumps +2.99999 SOL between its leader slots S+100 and S+300. */
  function jumpRpc(votePost: bigint, scanned: ScannedTx[]): ValidatorRpc {
    const leaders = new Set([S + 100, S + 300]);
    return {
      ...fakeRpc(E + 1, E),
      getInflationReward: async (_v, e) => (e === E ? { amount: SOL, postBalance: votePost, effectiveSlot: NEXT } : null),
      getSlotLeaders: async (start, limit) => Array.from({ length: limit }, (_, i) => (leaders.has(start + i) ? IDENT : 'other')),
      getBlockReward: async (slot) =>
        slot === S + 100 ? { lamports: 3_000_000n, postBalance: 10_002_500_000n }
        : slot === S + 300 ? { lamports: 3_000_000n, postBalance: 13_005_490_000n } : null,
      getFirstTxAtOrAfter: async (_a, slot) => (slot === S ? { slot: S + 1, preBalance: 10n * SOL } : { slot: slot + 1, preBalance: 13_004_490_000n }),
      scanAddressTxs: async function* () { yield* scanned; },
    };
  }

  beforeEach(async () => {
    await getDb().update(validators).set({ firstEpoch: E - 1 }).where(eq(validators.id, validatorId));
    await getDb().insert(validatorEpochs).values({ validatorId, epoch: E - 1, status: 'done', source: 'rpc', voteBalanceAfter: 10n * SOL, voteEffectiveSlot: S });
  });

  it('a vote→identity withdrawal found by the identity jump scan is booked on both wallets and reconciles both sides', async () => {
    const tx = solTx('VOTE2IDENT', S + 200, VOTE, IDENT, 3_000_000_000);
    const rpc = jumpRpc(8n * SOL, [
      { signature: 'v1', slot: S + 101, isVote: true, delta: -5000n },
      { signature: 'VOTE2IDENT', slot: S + 200, isVote: false, delta: 2_999_995_000n },
    ]);
    await validatorSync(userId, validatorId, { ...deps(rpc), getTransactionsBatch: async (sigs) => sigs.map(() => tx) });

    const real = await getDb().select().from(transfers).where(eq(transfers.signature, 'VOTE2IDENT'));
    const voteId = await walletId(VOTE);
    const identId = await walletId(IDENT);
    expect(real.map((r) => [r.walletId, r.direction, r.amountRaw]).sort()).toEqual(
      [[voteId, 'out', '3000000000'], [identId, 'in', '3000000000']].sort(),
    );
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const [e] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, E));
    expect(e).toMatchObject({ status: 'done', voteResidualLamports: 0n, identityResidualLamports: 0n });
    const { events } = await extract(userId, { walletIds: [voteId, identId] });
    expect(events.filter((ev) => ev.txHash === 'VOTE2IDENT')).toEqual([]);
  });

  it('an identity residual is booked and logged against the identity wallet', async () => {
    const rpc = jumpRpc(11n * SOL, [{ signature: 'v1', slot: S + 101, isVote: true, delta: -5000n }]);
    await validatorSync(userId, validatorId, deps(rpc));
    const rows = await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'));
    expect(rows.map((r) => [r.walletId, r.direction, r.amountRaw])).toEqual([[await walletId(IDENT), 'in', '2999995000']]);
    const logs = await getDb().select().from(appLogs).where(eq(appLogs.eventKind, 'validator_epoch_unreconciled'));
    expect(logs.map((l) => [l.walletId, l.message])).toEqual([
      [await walletId(IDENT), 'Epoch 1000: 3.0000 SOL could not be matched to transactions — use “Find transactions” on that row'],
    ]);
  });
});

describe('validatorSync — token (ATA) discovery', () => {
  const JITOSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
  const IDENT_ATA = '6cJn2Sf8ykiLzvTFNq64iC7S2v9FrWfxMxH13GP86Zrm';
  const BOOST_VAULT = '4r8Dq4YZQdCZQNc99g5UcWs5m6DJQ2fCHFxFdvZxCMGk';
  const zeroStats: ValidatorSyncDeps['fetchTrillium'] = async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] });
  // Real shape of 3M7sREpd… (2026-10-29, epoch 1071): the identity creates an ATA and receives 0.22 JitoSOL from a
  // Boost-program vault; its SOL footprint (rent + fee, −0.0009 SOL) sits inside every reconciliation tolerance, so the
  // balance walk never scans for it. Only the ATA history can find it.
  const claimTx = {
    description: '', type: 'INITIALIZE_ACCOUNT', source: 'ASSOCIATED_TOKEN_PROGRAM', fee: 5000, feePayer: IDENT, signature: 'JITO_CLAIM', slot: 1001 * 432_000 + 700, timestamp: 1_800_000_000,
    nativeTransfers: [{ fromUserAccount: IDENT, toUserAccount: 'ClaimStatus111111111111111111111111111111111', amount: 894080 }],
    tokenTransfers: [{ fromTokenAccount: 'VaultAta1111111111111111111111111111111111', toTokenAccount: IDENT_ATA, fromUserAccount: BOOST_VAULT, toUserAccount: IDENT, tokenAmount: 0.220357734, mint: JITOSOL, tokenStandard: 'Fungible' }],
    accountData: [
      { account: IDENT, nativeBalanceChange: -899080, tokenBalanceChanges: [] },
      { account: IDENT_ATA, nativeBalanceChange: 0, tokenBalanceChanges: [{ userAccount: IDENT, tokenAccount: IDENT_ATA, rawTokenAmount: { tokenAmount: '220357734', decimals: 9 }, mint: JITOSOL }] },
    ],
    transactionError: null, instructions: [], events: {},
  } as unknown as EnhancedTransaction;

  it('books an SPL token credit found in the identity ATA history, and persists the ATA cursor only after the insert', async () => {
    const discover = vi.fn<ValidatorSyncDeps['discoverAtaSigs']>(async (owner) =>
      owner === IDENT ? { signatures: ['JITO_CLAIM'], cursors: new Map([[IDENT_ATA, 'JITO_CLAIM']]) } : { signatures: [], cursors: new Map() });
    const batch = vi.fn(async (sigs: string[]) => sigs.map(() => claimTx));
    const rpc = balanceRpc(1003, { 1000: 2n * SOL, 1001: 2n * SOL, 1002: 2n * SOL });
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: batch, discoverAtaSigs: discover });

    const [ident] = await getDb().select().from(wallets).where(eq(wallets.address, IDENT));
    const rows = await getDb().select().from(transfers).where(eq(transfers.signature, 'JITO_CLAIM'));
    expect(rows.find((r) => r.walletId === ident!.id && r.mint === JITOSOL)).toMatchObject({ direction: 'in', amountRaw: '220357734', fromAddress: BOOST_VAULT, isSpam: false });
    // The ATA walk started from an empty cursor set and persisted the new high-water mark on the identity wallet.
    expect(discover.mock.calls.find((c) => c[0] === IDENT)![2].size).toBe(0);
    const cursors = await getDb().select().from(ataSyncCursors).where(eq(ataSyncCursors.walletId, ident!.id));
    expect(cursors).toEqual([expect.objectContaining({ ata: IDENT_ATA, lastSignature: 'JITO_CLAIM' })]);

    // Next sync: the cursor is handed back to the walk and the booked signature is not refetched.
    batch.mockClear();
    discover.mockClear();
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: batch, discoverAtaSigs: discover });
    expect(discover.mock.calls.find((c) => c[0] === IDENT)![2].get(IDENT_ATA)).toBe('JITO_CLAIM');
    expect(batch.mock.calls.flat(2)).not.toContain('JITO_CLAIM');
  });

  it('does not persist the ATA cursor when fetching the discovered signatures fails', async () => {
    const discover: ValidatorSyncDeps['discoverAtaSigs'] = async (owner) =>
      owner === IDENT ? { signatures: ['JITO_CLAIM'], cursors: new Map([[IDENT_ATA, 'JITO_CLAIM']]) } : { signatures: [], cursors: new Map() };
    const rpc = balanceRpc(1003, { 1000: 2n * SOL, 1001: 2n * SOL, 1002: 2n * SOL });
    await expect(validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async () => { throw new Error('helius down'); }, discoverAtaSigs: discover })).rejects.toThrow('helius down');
    expect(await getDb().select().from(ataSyncCursors)).toHaveLength(0);
  });
});

describe('validatorSync — sync phase', () => {
  it('publishes the running phase (token accounts, each epoch) and clears it when the sync ends, also on failure', async () => {
    const seen: Array<string | null> = [];
    const rpc = balanceRpc(1003, { 1000: 2n * SOL, 1001: 2n * SOL, 1002: 2n * SOL });
    const origInfl = rpc.getInflationReward;
    rpc.getInflationReward = async (v, e) => { seen.push(getSyncPhase(validatorId)); return origInfl(v, e); };
    const d: ValidatorSyncDeps = {
      ...deps(rpc, async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] })),
      discoverAtaSigs: async () => { seen.push(getSyncPhase(validatorId)); return { signatures: [], cursors: new Map() }; },
    };
    await validatorSync(userId, validatorId, d);
    // firstEpoch is unknown in this fixture: the binary search over inflation records runs under 'first-epoch'.
    expect(seen[0]).toBe('first-epoch');
    expect(seen).toContain('token-accounts');
    expect(seen).toContain('epoch:1001');
    expect(getSyncPhase(validatorId)).toBeNull();

    const failing = { ...d, rpc: { ...rpc, getEpochInfo: async () => { throw new Error('rpc down'); } } };
    await expect(validatorSync(userId, validatorId, failing)).rejects.toThrow('rpc down');
    expect(getSyncPhase(validatorId)).toBeNull();
  });
});

describe('validatorSync — withdraw-authority discovery', () => {
  const WITHDRAWER = '7BWGRwD8mCJt5Gf62jhNxfvmWDgNVJQSkfwbNk1Uu7Gm';
  const zeroStats: ValidatorSyncDeps['fetchTrillium'] = async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] });
  const WD_SLOT = 1001 * 432_000 + 500;
  // Vote-program Withdraw of 2 SOL to BOT (data = discriminant 3 + u64), parsed by Helius as UNKNOWN without nativeTransfers.
  const withdrawTx = {
    description: '', type: 'UNKNOWN', source: 'UNKNOWN', fee: 5000, feePayer: WITHDRAWER, signature: 'WD1001', slot: WD_SLOT, timestamp: 1_800_000_000,
    nativeTransfers: [], tokenTransfers: [], transactionError: null, events: {},
    accountData: [
      { account: WITHDRAWER, nativeBalanceChange: -5000, tokenBalanceChanges: [] },
      { account: VOTE, nativeBalanceChange: -2_000_000_000, tokenBalanceChanges: [] },
      { account: BOT, nativeBalanceChange: 2_000_000_000, tokenBalanceChanges: [] },
    ],
    instructions: [{ programId: 'Vote111111111111111111111111111111111111111', accounts: [VOTE, BOT, WITHDRAWER], data: '4HSo5Vt78TLnyZvF', innerInstructions: [] }],
  } as unknown as EnhancedTransaction;
  const otherTx = solTx('OTHER', WD_SLOT + 10, WITHDRAWER, BOT, 1_000_000, WITHDRAWER);
  const rpcWithWithdrawer = (withdrawer: string, complete = true): ValidatorRpc => ({
    ...balanceRpc(1003, { 1000: 2n * SOL, 1001: 1n * SOL, 1002: 2n * SOL }),
    getVoteWithdrawer: async () => withdrawer,
    listSignatures: async (a) => (a === withdrawer ? { signatures: [{ signature: 'WD1001', slot: WD_SLOT }, { signature: 'OTHER', slot: WD_SLOT + 10 }], complete } : { signatures: [], complete: true }),
  });

  it('books withdrawals found in the withdraw authority history, so the vote epoch reconciles; other txs are not refetched', async () => {
    const batch = vi.fn(async (sigs: string[]) => sigs.map((x) => (x === 'WD1001' ? withdrawTx : otherTx)));
    await validatorSync(userId, validatorId, { ...deps(rpcWithWithdrawer(WITHDRAWER), zeroStats), getTransactionsBatch: batch });
    const [vote] = await getDb().select().from(wallets).where(eq(wallets.address, VOTE));
    const rows = await getDb().select().from(transfers).where(eq(transfers.signature, 'WD1001'));
    expect(rows.find((r) => r.walletId === vote!.id)).toMatchObject({ direction: 'out', amountRaw: String(2n * SOL), toAddress: BOT, type: 'VOTE_WITHDRAW' });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    expect((await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 1001)))[0]).toMatchObject({ status: 'done', voteResidualLamports: 0n });

    batch.mockClear();
    await validatorSync(userId, validatorId, { ...deps(rpcWithWithdrawer(WITHDRAWER), zeroStats), getTransactionsBatch: batch });
    expect(batch.mock.calls.flat(2)).not.toContain('WD1001');
    expect(batch.mock.calls.flat(2)).not.toContain('OTHER');
  });

  it('skips the authority history when the identity is the withdrawer, or the history is longer than the cap', async () => {
    for (const [withdrawer, complete] of [[IDENT, true], [WITHDRAWER, false]] as const) {
      const rpc = rpcWithWithdrawer(withdrawer, complete);
      const list = vi.spyOn(rpc, 'listSignatures');
      const batch = vi.fn(async (sigs: string[]) => sigs.map(() => withdrawTx));
      await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: batch });
      if (withdrawer === IDENT) expect(list).not.toHaveBeenCalled();
      expect(batch.mock.calls.flat(2)).not.toContain('WD1001');
    }
  });
});

describe('validatorSync — reopening settled epochs', () => {
  const zeroStats: ValidatorSyncDeps['fetchTrillium'] = async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] });

  it('maps a vote slot to the epoch whose window (eff(k−1), eff(k)] holds it', () => {
    const eff = (e: number) => (e + 1) * 432_000 + 7;
    expect(voteEpochOfSlot(1001 * 432_000 + 7, eff)).toBe(1000);
    expect(voteEpochOfSlot(1001 * 432_000 + 8, eff)).toBe(1001);
    expect(voteEpochOfSlot(1002 * 432_000 + 7, eff)).toBe(1001);
    expect(voteEpochOfSlot(1002 * 432_000 + 8, eff)).toBe(1002);
  });

  it('a cross-referenced vote outflow reopens its done epoch in the same run and clears the VALIDATOR_UNRECONCILED row', async () => {
    const rpc = balanceRpc(1003, { 1000: 2n * SOL, 1001: 1n * SOL, 1002: 2n * SOL });
    await validatorSync(userId, validatorId, deps(rpc, zeroStats));
    const [before] = await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'));
    expect(before).toMatchObject({ signature: `epoch:1001:VALIDATOR_UNRECONCILED:${VOTE}`, direction: 'out', amountRaw: String(2n * SOL) });
    expect((await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 1001)))[0]!.status).toBe('done');

    // The withdrawal shows up later on a regular wallet of the same user.
    // Fee paid by the cold wallet: the steady fake identity balance must not see a fee row.
    const tx = solTx('WITHDRAW1001', 1001 * 432_000 + 500, VOTE, BOT, 2_000_000_000, BOT);
    const [cold] = await getDb().insert(wallets).values({ userId, address: BOT, label: 'Cold' }).returning();
    await ingestEnhancedTransactions(userId, cold!, [tx]);

    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async (sigs) => sigs.map(() => tx) });
    const [vote] = await getDb().select().from(wallets).where(eq(wallets.address, VOTE));
    const real = await getDb().select().from(transfers).where(eq(transfers.signature, 'WITHDRAW1001'));
    expect(real.find((r) => r.walletId === vote!.id)).toMatchObject({ direction: 'out', amountRaw: String(2n * SOL) });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const [e1001] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 1001));
    expect(e1001).toMatchObject({ status: 'done', voteResidualLamports: 0n });
  });
});

describe('validatorSync — reopening mid-run', () => {
  it('a row ingested while processing epoch k that lands in settled k−1 reprocesses k−1 in the same run', async () => {
    const zeroStats: ValidatorSyncDeps['fetchTrillium'] = async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] });
    const mev = 500_000_000;
    await validatorSync(userId, validatorId, deps(balanceRpc(1002, { 1000: 2n * SOL, 1001: 3n * SOL + BigInt(mev) }), zeroStats));
    expect((await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).map((r) => r.signature)).toEqual([`epoch:1001:VALIDATOR_UNRECONCILED:${VOTE}`]);

    // Claim(1001) surfaces only now (processing 1002) but its slot lies in 1001's vote window.
    const claim1001 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1001));
    const rpc: ValidatorRpc = {
      ...balanceRpc(1003, { 1000: 2n * SOL, 1001: 3n * SOL + BigInt(mev), 1002: 4n * SOL + BigInt(mev) }),
      getSignatures: async (addr) => (addr === claim1001 ? [{ signature: 'CLAIM1001', slot: 1001 * 432_000 + 500 }] : []),
    };
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async (sigs) => sigs.map((sig) => claimTx(sig, 1001 * 432_000 + 500, mev, claim1001)) });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).toHaveLength(0);
    const st = await getDb().select().from(validatorEpochs);
    expect(st.map((e) => [e.epoch, e.status, e.voteResidualLamports]).sort()).toEqual([[1000, 'done', null], [1001, 'done', 0n], [1002, 'done', 0n]]);
  });
});

describe('validatorSync — MEV claim verification', () => {
  const zeroStats: ValidatorSyncDeps['fetchTrillium'] = async (e) => ({ kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 0n, voteCostLamports: 0n, mevToValidatorLamports: 0n, inflationLamports: SOL }] });

  it('a tx that merely references the ClaimStatus PDA (no Jito claim instruction for the vote account) is not booked as MEV', async () => {
    const mev = 500_000_000;
    const claim1001 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1001));
    const rpc: ValidatorRpc = {
      ...balanceRpc(1003, { 1000: 2n * SOL, 1001: 3n * SOL + BigInt(mev), 1002: 4n * SOL + BigInt(mev) }),
      getSignatures: async (addr) => (addr === claim1001 ? [{ signature: 'FAKE1001', slot: 1001 * 432_000 + 500 }] : []),
    };
    // Anyone can send SOL to the vote account in a tx that lists the PDA as a read-only key.
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async (sigs) => sigs.map((sig) => claimTx(sig, 1001 * 432_000 + 500, mev)) });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'MEV_COMMISSION'))).toHaveLength(0);
    expect(await getDb().select().from(transfers).where(eq(transfers.signature, 'FAKE1001'))).toHaveLength(0);
    // The unexplained credit stays visible as a residual instead of becoming income.
    expect((await getDb().select().from(transfers).where(eq(transfers.type, 'VALIDATOR_UNRECONCILED'))).map((r) => r.signature)).toEqual([`epoch:1001:VALIDATOR_UNRECONCILED:${VOTE}`]);
  });

  it('only the instruction\'s amount is booked as MEV: a transfer bundled into the claim tx stays a residual', async () => {
    const mev = 500_000_000;
    const dust = 20_000_000;
    const claim1001 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1001));
    const rpc: ValidatorRpc = {
      ...balanceRpc(1003, { 1000: 2n * SOL, 1001: 3n * SOL + BigInt(mev + dust), 1002: 4n * SOL + BigInt(mev + dust) }),
      getSignatures: async (addr) => (addr === claim1001 ? [{ signature: 'CLAIM1001', slot: 1001 * 432_000 + 500 }] : []),
    };
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async (sigs) => sigs.map((sig) => claimTx(sig, 1001 * 432_000 + 500, mev + dust, claim1001, mev)) });
    const [claim] = await getDb().select().from(transfers).where(eq(transfers.signature, 'CLAIM1001'));
    expect(claim).toMatchObject({ type: 'MEV_COMMISSION', direction: 'in', amountRaw: String(mev), fromAddress: await tipDistributionAddress(VOTE, 1001) });
    expect(await getDb().select().from(transfers).where(eq(transfers.signature, 'CLAIM1001'))).toHaveLength(1);
    const [e1001] = await getDb().select().from(validatorEpochs).where(eq(validatorEpochs.epoch, 1001));
    expect(e1001).toMatchObject({ mevLamports: BigInt(mev), voteResidualLamports: BigInt(dust) });
  });

  it('a failed claim tx is not booked', async () => {
    const mev = 500_000_000;
    const claim1001 = await claimStatusAddress(VOTE, await tipDistributionAddress(VOTE, 1001));
    const rpc: ValidatorRpc = {
      ...balanceRpc(1003, { 1000: 2n * SOL, 1001: 3n * SOL, 1002: 4n * SOL }),
      getSignatures: async (addr) => (addr === claim1001 ? [{ signature: 'FAILED1001', slot: 1001 * 432_000 + 500 }] : []),
    };
    const failed = (sig: string) => ({ ...claimTx(sig, 1001 * 432_000 + 500, mev, claim1001), transactionError: { error: 'InstructionError' } });
    await validatorSync(userId, validatorId, { ...deps(rpc, zeroStats), getTransactionsBatch: async (sigs) => sigs.map(failed) });
    expect(await getDb().select().from(transfers).where(eq(transfers.type, 'MEV_COMMISSION'))).toHaveLength(0);
  });
});

describe('validatorSync — failure before epoch bookkeeping', () => {
  it('flags both bundle wallets and rethrows', async () => {
    const ws = await getDb().select().from(wallets);
    await getDb().insert(syncStatus).values(ws.map((w) => ({ userId, walletId: w.id, status: 'syncing' })));
    const rpc: ValidatorRpc = { ...fakeRpc(503, 500), getEpochInfo: async () => { throw new Error('rpc down'); } };
    await expect(validatorSync(userId, validatorId, deps(rpc))).rejects.toThrow('rpc down');
    const statuses = await getDb().select().from(syncStatus);
    expect(statuses.map((r) => [r.status, r.errorMessage])).toEqual([
      ['error', 'Validator sync failed; will retry on next sync'],
      ['error', 'Validator sync failed; will retry on next sync'],
    ]);
  });
});

describe('prewarmEpochStats', () => {
  it('fills missing epochs once and reports counts', async () => {
    const fetchEpoch = vi.fn<ValidatorSyncDeps['fetchTrillium']>(async (e) =>
      e === 553 ? { kind: 'unavailable', error: 'x' } : { kind: 'ok', rows: [{ epoch: e, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 1n, voteCostLamports: 1n, mevToValidatorLamports: 0n, inflationLamports: 1n }] });
    expect(await prewarmEpochStats(552, 554, { sources: [{ name: 'trillium', fetch: fetchEpoch }], log: () => {} })).toEqual({ ok: 2, notFound: 0, unavailable: 1 });
    expect(await prewarmEpochStats(552, 554, { sources: [{ name: 'trillium', fetch: fetchEpoch }], log: () => {} })).toEqual({ ok: 2, notFound: 0, unavailable: 1 });
    expect(fetchEpoch).toHaveBeenCalledTimes(4);
  });
});
