/**
 * Wave 1 hardening regression tests (audit 2026-06):
 *  - boundary validation returns 400 instead of crashing the async handler
 *    (non-uuid into uuid column, Invalid Date, non-numeric amount)
 *  - PUT /api/transfers/:id ownership gate (IDOR): user B cannot mutate
 *    user A's transfer, and unknown categoryIds are rejected
 *  - backup import rejects an oversized compressed body
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { gzipSync } from 'zlib';
import { randomBytes } from 'crypto';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
});

const app = createApp();

async function registerAndAuth(email: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password: 'secret123', name: 'X' });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

async function createWallet(token: string, address: string): Promise<string> {
  const res = await request(app)
    .post('/api/wallets')
    .set('Authorization', `Bearer ${token}`)
    .send({ address, label: 'W' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function manualTransfer(token: string, walletId: string): Promise<string> {
  const res = await request(app)
    .post('/api/transfers')
    .set('Authorization', `Bearer ${token}`)
    .send({
      walletId,
      direction: 'in',
      amount: '100',
      amountRaw: '100',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: 'USDC',
      decimals: 0,
      type: 'TRANSFER',
      fromAddress: 'OtherWallet1111111111111111111111111111111',
      toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      signature: `wave1-${Math.random()}`,
      priceUsd: '1',
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('Wave 1: boundary validation', () => {
  let token = '';
  beforeAll(async () => {
    token = await registerAndAuth('wave1-validation@example.com');
  });

  it('rejects a non-uuid walletId query with 400 (not a 500/crash)', async () => {
    const res = await request(app)
      .get('/api/transfers?walletId=not-a-uuid')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('rejects an invalid dateFrom with 400', async () => {
    const res = await request(app)
      .get('/api/transfers?dateFrom=zzz')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('rejects a non-numeric amountFrom with 400', async () => {
    const res = await request(app)
      .get('/api/transfers?amountFrom=abc')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('rejects a non-uuid :id path param with 400 on wallets/categories/contacts', async () => {
    for (const path of ['/api/wallets/nope', '/api/categories/nope', '/api/contacts/nope']) {
      const res = await request(app)
        .delete(path)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(400);
    }
  });

  it('still serves a valid request', async () => {
    const res = await request(app)
      .get('/api/transfers')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });
});

describe('Wave 1: PUT /api/transfers/:id ownership (IDOR)', () => {
  let tokenA = '';
  let tokenB = '';
  let transferA = '';

  beforeAll(async () => {
    tokenA = await registerAndAuth('wave1-owner-a@example.com');
    tokenB = await registerAndAuth('wave1-owner-b@example.com');
    const walletA = await createWallet(tokenA, 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT');
    transferA = await manualTransfer(tokenA, walletA);
  });

  it("user B cannot mutate user A's transfer (404, no category wipe)", async () => {
    // create a category owned by B
    const treeB = await request(app)
      .post('/api/category-trees')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'B', treeType: 'custom' });
    const catB = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ treeId: treeB.body.id, name: 'B-cat' });

    const res = await request(app)
      .put(`/api/transfers/${transferA}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ categoryIds: [catB.body.id] });
    expect(res.status).toBe(404);
  });

  it('rejects a categoryId the caller does not own with 400', async () => {
    // A tries to attach B's category to A's own transfer
    const treeB = await request(app)
      .post('/api/category-trees')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'B2', treeType: 'custom' });
    const catB = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ treeId: treeB.body.id, name: 'B-cat-2' });

    const res = await request(app)
      .put(`/api/transfers/${transferA}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ categoryIds: [catB.body.id] });
    expect(res.status).toBe(400);
  });
});

describe('Wave 1: backup import body limit', () => {
  let token = '';
  beforeAll(async () => {
    token = await registerAndAuth('wave1-backup@example.com');
  });

  it('rejects an oversized compressed body (> 8mb) with 413', async () => {
    // Random bytes are incompressible, so 9MB stays ~9MB gzipped — over the
    // 8mb express.raw limit, which returns 413 before the handler runs.
    const big = randomBytes(9 * 1024 * 1024);
    const res = await request(app)
      .post('/api/backup/import')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/gzip')
      .send(gzipSync(big));
    expect(res.status).toBe(413);
  });
});
