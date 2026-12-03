import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { validators, wallets, validatorEpochs } from '../src/db/schema.js';

const guardMock = vi.fn();
vi.mock('../src/services/wallet-import-guard.js', () => ({ checkWalletEligibility: (...a: unknown[]) => guardMock(...a) }));
const enqueueMock = vi.fn((_item: { userId: string; walletId: string }) => ({ queued: true }));
vi.mock('../src/services/sync-queue.js', () => ({ enqueueSync: (item: { userId: string; walletId: string }) => enqueueMock(item) }));
const rescanMock = vi.fn();
vi.mock('../src/modules/validators/identity-reconcile.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/validators/identity-reconcile.js')>()),
  rescanWindow: (...a: unknown[]) => rescanMock(...a),
}));
const processEpochMock = vi.fn();
const fakeDeps = { rpc: { getEpochInfo: async () => ({ epoch: 1000, absoluteSlot: 0 }) } };
vi.mock('../src/modules/validators/validator-sync.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/validators/validator-sync.js')>()),
  defaultValidatorSyncDeps: () => fakeDeps,
  processEpoch: (...a: unknown[]) => processEpochMock(...a),
}));

const { createApp } = await import('../src/app.js');
const { registerValidatorModule } = await import('../src/modules/validators/index.js');
const { _resetModuleRegistryForTests } = await import('../src/services/module-registry.js');
const { grantEntitlement, revokeEntitlement } = await import('../src/services/entitlements.js');
const { tagForType } = await import('../src/services/tax-export/events.js');
const { enqueueEntitledValidators, startValidatorEpochTimer } = await import('../src/modules/validators/timer.js');
const { validatorSync } = await import('../src/modules/validators/validator-sync.js');
const { setSyncPhase } = await import('../src/modules/validators/phase.js');
type SyncDeps = Parameters<typeof validatorSync>[2];

const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';
let app: ReturnType<typeof createApp>;
let token = '';
let userId = '';

// The suite also runs under VALIDATORS_ENABLED=false (isolation check); this file needs the module on.
const ambientEnabled = process.env['VALIDATORS_ENABLED'];
afterAll(() => {
  if (ambientEnabled === undefined) delete process.env['VALIDATORS_ENABLED'];
  else process.env['VALIDATORS_ENABLED'] = ambientEnabled;
});

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  delete process.env['VALIDATORS_ENABLED'];
  _resetModuleRegistryForTests();
  app = createApp({ modules: [registerValidatorModule] });
  guardMock.mockReset();
  enqueueMock.mockClear();
  rescanMock.mockReset();
  rescanMock.mockResolvedValue({ inserted: 3, deltaSum: 0n });
  processEpochMock.mockReset();
  processEpochMock.mockResolvedValue({ status: 'done', inserted: 0 });
  guardMock.mockResolvedValue({ ok: false, reason: 'validator', validator: { vote: VOTE, identity: IDENT } });
  await setupTestDb();
  const reg = await request(app).post('/api/auth/register').send({ email: 'm@x.io', password: 'secret123', name: 'M' });
  token = reg.body.token;
  userId = reg.body.user.id;
  await grantEntitlement(userId, 'validators', { source: 'admin' });
});

const S = 432_000;
const auth = () => ({ Authorization: `Bearer ${token}` });

async function createValidatorWithEpochs(): Promise<string> {
  const c = await request(app).post('/api/wallets').set(auth()).send({ address: VOTE, label: 'Validator', asValidator: true });
  const id = c.body.validator.id as string;
  await getDb().insert(validatorEpochs).values([
    { validatorId: id, epoch: 899, status: 'done', source: 'rpc', voteEffectiveSlot: 900 * S + 5 },
    { validatorId: id, epoch: 900, status: 'partial', source: 'rpc', voteEffectiveSlot: 901 * S + 7 },
  ]);
  return id;
}

async function waitFor(cond: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

const scanStatus = async (id: string, wallet: string) =>
  (await request(app).get(`/api/validators/${id}/epochs/900/scan?wallet=${wallet}`).set(auth())).body as { status: string; inserted?: number };

describe('validator module routes', () => {
  it('creates validator + two wallets in one go', async () => {
    const r = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.status).toBe(201);
    expect(r.body.validator.voteAddress).toBe(VOTE);
    expect(r.body.wallets.map((w: { kind: string }) => w.kind).sort()).toEqual(['validator_identity', 'validator_vote']);
    const vote = (r.body.wallets as Array<{ id: string; kind: string }>).find((w) => w.kind === 'validator_vote')!;
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledWith({ userId, walletId: vote.id });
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

  it('progress counts terminal epochs against [firstEpoch, lastClosed] from the current RPC epoch', async () => {
    const id = await createValidatorWithEpochs();
    await getDb().insert(validatorEpochs).values({ validatorId: id, epoch: 901, status: 'retry', source: 'rpc' });
    // firstEpoch unknown (binary search not run yet): no total, but the counts are there.
    let p = await request(app).get(`/api/validators/${id}/progress`).set(auth());
    expect(p.status).toBe(200);
    expect(p.body).toEqual({ firstEpoch: null, lastClosed: 999, total: null, terminal: 2, lowestTerminal: 899, highestTerminal: 900, partial: 1, pending: 1, phase: null });
    await getDb().update(validators).set({ firstEpoch: 899 }).where(eq(validators.id, id));
    p = await request(app).get(`/api/validators/${id}/progress`).set(auth());
    expect(p.body).toEqual({ firstEpoch: 899, lastClosed: 999, total: 101, terminal: 2, lowestTerminal: 899, highestTerminal: 900, partial: 1, pending: 1, phase: null });
    setSyncPhase(id, 'epoch:901');
    p = await request(app).get(`/api/validators/${id}/progress`).set(auth());
    expect(p.body.phase).toBe('epoch:901');
    setSyncPhase(id, null);
    expect((await request(app).get('/api/validators/00000000-0000-4000-8000-000000000000/progress').set(auth())).status).toBe(404);
  });

  it('scan of an epoch that was never processed is refused; job status is idle', async () => {
    const c = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    const id = c.body.validator.id as string;
    const s = await request(app).post(`/api/validators/${id}/epochs/901/scan`).set('Authorization', `Bearer ${token}`).send({ wallet: 'vote' });
    expect(s.status).toBe(404);
    expect(s.body.error).toBe('epoch_not_processed');
    const st = await request(app).get(`/api/validators/${id}/epochs/901/scan?wallet=vote`).set('Authorization', `Bearer ${token}`);
    expect(st.body).toEqual({ status: 'idle' });
    const bad = await request(app).get(`/api/validators/${id}/epochs/901/scan?wallet=both`).set('Authorization', `Bearer ${token}`);
    expect(bad.status).toBe(400);
  });

  it('epoch timer enqueues the vote wallet of entitled validators only', async () => {
    const c = await request(app).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    const vote = (c.body.wallets as Array<{ id: string; kind: string }>).find((w) => w.kind === 'validator_vote')!;
    enqueueMock.mockClear();
    expect(await enqueueEntitledValidators()).toBe(1);
    expect(enqueueMock).toHaveBeenCalledWith({ userId, walletId: vote.id });
    await revokeEntitlement(userId, 'validators');
    enqueueMock.mockClear();
    expect(await enqueueEntitledValidators()).toBe(0);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('another user\'s validator id is 404 on every route', async () => {
    const id = await createValidatorWithEpochs();
    const reg = await request(app).post('/api/auth/register').send({ email: 'other@x.io', password: 'secret123', name: 'O' });
    await grantEntitlement(reg.body.user.id, 'validators', { source: 'admin' });
    const h = { Authorization: `Bearer ${reg.body.token}` };
    expect((await request(app).get(`/api/validators/${id}/epochs`).set(h)).status).toBe(404);
    expect((await request(app).get(`/api/validators/${id}/epochs/900/scan?wallet=vote`).set(h)).status).toBe(404);
    expect((await request(app).get(`/api/validators/${id}/epochs/900/scan-estimate`).set(h)).status).toBe(404);
    expect((await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(h).send({ wallet: 'vote' })).status).toBe(404);
    expect(rescanMock).not.toHaveBeenCalled();
  });

  it('scan job rescans the vote window (eff(k−1), eff(k)] and the identity epoch, then reprocesses the epoch', async () => {
    const id = await createValidatorWithEpochs();
    const v = await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'vote' });
    expect(v.status).toBe(202);
    await waitFor(async () => (await scanStatus(id, 'vote')).status === 'done');
    expect(await scanStatus(id, 'vote')).toEqual({ status: 'done', inserted: 3 });
    expect(rescanMock).toHaveBeenLastCalledWith(userId, expect.anything(), expect.objectContaining({ address: VOTE }), 900 * S + 6, 901 * S + 7, fakeDeps);

    const i = await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'identity' });
    expect(i.status).toBe(202);
    await waitFor(async () => (await scanStatus(id, 'identity')).status === 'done');
    expect(rescanMock).toHaveBeenLastCalledWith(userId, expect.anything(), expect.objectContaining({ address: IDENT }), 900 * S, 901 * S - 1, fakeDeps);
    expect(processEpochMock).toHaveBeenCalledTimes(2);
    expect(processEpochMock).toHaveBeenLastCalledWith(userId, expect.anything(), 900, expect.objectContaining({ lastClosed: 999 }), fakeDeps);
  });

  it('one running scan per user: a second POST is 409 scan_in_progress', async () => {
    const id = await createValidatorWithEpochs();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    rescanMock.mockImplementation(async () => { await gate; return { inserted: 0, deltaSum: 0n }; });
    expect((await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'vote' })).status).toBe(202);
    const second = await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'identity' });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('scan_in_progress');
    release();
    await waitFor(async () => (await scanStatus(id, 'vote')).status === 'done');
    expect((await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'identity' })).status).toBe(202);
    await waitFor(async () => (await scanStatus(id, 'identity')).status === 'done');
  });

  it('scan job and validatorSync of the same validator never overlap', async () => {
    const id = await createValidatorWithEpochs();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    rescanMock.mockImplementation(async () => {
      events.push('scan:start');
      await gate;
      events.push('scan:end');
      return { inserted: 0, deltaSum: 0n };
    });
    expect((await request(app).post(`/api/validators/${id}/epochs/900/scan`).set(auth()).send({ wallet: 'vote' })).status).toBe(202);
    await waitFor(() => events.includes('scan:start'));
    const syncDeps = { rpc: { getEpochInfo: async () => { events.push('sync:start'); throw new Error('stop here'); } } } as unknown as SyncDeps;
    const sync = validatorSync(userId, id, syncDeps).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual(['scan:start']);
    release();
    await sync;
    expect(events).toEqual(['scan:start', 'scan:end', 'sync:start']);
    await waitFor(async () => (await scanStatus(id, 'vote')).status === 'done');
  });

  it('validator import counts two wallets against the cap', async () => {
    const prev = process.env['MAX_WALLETS_PER_USER'];
    process.env['MAX_WALLETS_PER_USER'] = '2';
    try {
      await getDb().insert(wallets).values({ userId, address: 'PlainAddr111111111111111111111111111111111', label: 'plain' });
      const r = await request(app).post('/api/wallets').set(auth()).send({ address: VOTE, label: 'Validator', asValidator: true });
      expect(r.status).toBe(422);
      expect(r.body).toEqual({ error: 'wallet_limit_reached', limit: 2 });
      expect(await getDb().select().from(validators)).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env['MAX_WALLETS_PER_USER'];
      else process.env['MAX_WALLETS_PER_USER'] = prev;
    }
  });

  it('a unique violation inside the create transaction maps to 409 wallet_exists', async () => {
    await getDb().insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'stale' });
    const r = await request(app).post('/api/wallets').set(auth()).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('wallet_exists');
    expect(await getDb().select().from(validators)).toHaveLength(1);
    expect(await getDb().select().from(wallets)).toHaveLength(0);
  });

  it('epoch timer fires ~60 s after start, then every 6 h', () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => 0);
      const t = startValidatorEpochTimer(run);
      vi.advanceTimersByTime(59_999);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(6 * 60 * 60 * 1000);
      expect(run).toHaveBeenCalledTimes(2);
      clearInterval(t);
    } finally {
      vi.useRealTimers();
    }
  });

  it('VALIDATORS_ENABLED=false registers nothing', async () => {
    process.env['VALIDATORS_ENABLED'] = 'false';
    _resetModuleRegistryForTests();
    const off = createApp({ modules: [registerValidatorModule] });
    delete process.env['VALIDATORS_ENABLED'];
    const r = await request(off).post('/api/wallets').set('Authorization', `Bearer ${token}`).send({ address: VOTE, label: 'Validator', asValidator: true });
    expect(r.body.error).toBe('validator_requires_plan');
    const [v] = await getDb().insert(validators).values({ userId, voteAddress: VOTE, identityAddress: IDENT, label: 'Validator' }).returning();
    const e = await request(off).get(`/api/validators/${v!.id}/epochs`).set('Authorization', `Bearer ${token}`);
    expect(e.status).toBe(404);
  });

  it('tax tags for validator types', () => {
    expect(tagForType('VALIDATOR_INFLATION')).toBe('staking_reward');
    expect(tagForType('BLOCK_REWARD')).toBe('staking_reward');
    expect(tagForType('MEV_COMMISSION')).toBe('staking_reward');
    expect(tagForType('VOTE_FEES')).toBe('fee');
    expect(tagForType('VALIDATOR_UNRECONCILED')).toBeNull();
  });
});
