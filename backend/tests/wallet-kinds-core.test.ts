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
