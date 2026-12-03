/**
 * Route-level test for the preflight guard wired into POST /api/wallets.
 *
 * Mocks the guard module directly (rather than re-mocking fetch through it)
 * so each test states its scenario in one line: ok / ineligible / throws.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';

const guardMock = vi.fn();
vi.mock('../src/services/wallet-import-guard.js', () => ({
  checkWalletEligibility: (...args: unknown[]) => guardMock(...args),
}));

const { createApp } = await import('../src/app.js');

const app = createApp();
let token = '';
const ADDR = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const IDENTITY = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  delete process.env['HELIUS_API_KEY']; // sync queue is a no-op for this test
  guardMock.mockReset();
  await setupTestDb();
  const reg = await request(app)
    .post('/api/auth/register')
    .send({ email: 'g@example.com', password: 'secret123', name: 'G' });
  token = reg.body.token;
});

describe('POST /api/wallets — preflight guard', () => {
  it('returns 201 when guard passes', async () => {
    guardMock.mockResolvedValueOnce({ ok: true });
    const r = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Main' });
    expect(r.status).toBe(201);
    expect(guardMock).toHaveBeenCalledWith(ADDR);
  });

  it('returns 422 with reason=high_frequency when guard rejects', async () => {
    guardMock.mockResolvedValueOnce({
      ok: false,
      reason: 'high_frequency',
      details: { txCount: 1000, spanSeconds: 9420 },
    });
    const r = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Main' });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({
      error: 'wallet_ineligible',
      reason: 'high_frequency',
      details: { txCount: 1000, spanSeconds: 9420 },
    });
  });

  it('returns 422 validator_requires_plan for a validator address (module off)', async () => {
    const validator = { vote: ADDR, identity: IDENTITY };
    guardMock.mockResolvedValueOnce({ ok: false, reason: 'validator', validator });
    const r = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Main' });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: 'validator_requires_plan', validator });
  });

  it('returns 503 when guard throws (fail-closed)', async () => {
    guardMock.mockRejectedValueOnce(new Error('RPC timeout'));
    const r = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Main' });
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'wallet_check_unavailable' });
  });

  it('runs duplicate check BEFORE guard (saves an RPC call)', async () => {
    guardMock.mockResolvedValueOnce({ ok: true });
    await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Main' });
    expect(guardMock).toHaveBeenCalledTimes(1);

    // Second add with the same address — should 409 without invoking guard again.
    guardMock.mockClear();
    const r = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: ADDR, label: 'Dup' });
    expect(r.status).toBe(409);
    expect(guardMock).not.toHaveBeenCalled();
  });
});
