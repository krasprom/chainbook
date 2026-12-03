/**
 * End-to-end smoke test: register → POST /wallets → manual transfer → GET /transfers.
 * Uses pg-mem (in-memory Postgres). No external services touched.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
});

const app = createApp();

describe('integration: auth + wallets + transfers', () => {
  let token = '';
  let walletId = '';

  it('registers a new user and returns a token', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'alice@example.com', password: 'secret123', name: 'Alice' });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.email).toBe('alice@example.com');
    token = res.body.token;
  });

  it('logs in with the same credentials', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice@example.com', password: 'secret123' });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
  });

  it('rejects /api/wallets without a token', async () => {
    const res = await request(app).get('/api/wallets');
    expect(res.status).toBe(401);
  });

  it('creates a wallet (POST /api/wallets)', async () => {
    const res = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({
        address: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
        label: 'Main',
      });
    expect(res.status).toBe(201);
    expect(res.body.address).toBe('BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT');
    walletId = res.body.id;
  });

  it('lists wallets (GET /api/wallets)', async () => {
    const res = await request(app)
      .get('/api/wallets')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(1);
    expect(res.body[0].label).toBe('Main');
  });

  it('creates a manual transfer (POST /api/transfers)', async () => {
    const res = await request(app)
      .post('/api/transfers')
      .set('Authorization', `Bearer ${token}`)
      .send({
        walletId,
        direction: 'in',
        amount: '100',
        amountRaw: '100000000',
        mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        symbol: 'USDC',
        decimals: 6,
        type: 'TRANSFER',
        fromAddress: 'OtherWallet1111111111111111111111111111111',
        toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
        signature: 'manual-test-1',
      });
    expect(res.status).toBe(201);
    expect(res.body.symbol).toBe('USDC');
    expect(res.body.isManual).toBe(true);
  });

  it('lists transfers with pagination (GET /api/transfers)', async () => {
    const res = await request(app)
      .get('/api/transfers')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0].symbol).toBe('USDC');
  });

  it('filters transfers by direction', async () => {
    const res = await request(app)
      .get('/api/transfers?direction=out')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
  });

  it('returns transfer stats (GET /api/transfers/stats)', async () => {
    const res = await request(app)
      .get('/api/transfers/stats')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThanOrEqual(1);
  });

  it('labels a counterparty that is one of the user\'s own wallets (with its color)', async () => {
    // Register a second account in the config with a color, then a transfer
    // whose counterparty is that account's address — it must resolve to the
    // wallet label/kind, not a raw address.
    const cold = await request(app)
      .post('/api/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({
        address: 'C0LDStorAge11111111111111111111111111111111',
        label: 'Cold storage',
        color: 'indigo',
      })
      .expect(201);
    expect(cold.body.label).toBe('Cold storage');

    await request(app)
      .post('/api/transfers')
      .set('Authorization', `Bearer ${token}`)
      .send({
        walletId,
        direction: 'out',
        amount: '5',
        amountRaw: '5000000000',
        mint: 'So11111111111111111111111111111111111111111',
        symbol: 'SOL',
        decimals: 9,
        type: 'TRANSFER',
        fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
        toAddress: 'C0LDStorAge11111111111111111111111111111111',
        signature: 'manual-self-transfer',
      })
      .expect(201);

    const res = await request(app)
      .get('/api/transfers?direction=out')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const row = (res.body.data as Array<{ signature: string; counterpartyLabel: string | null; counterpartyLabelKind: string | null; counterpartyColor: string | null }>)
      .find((r) => r.signature === 'manual-self-transfer');
    expect(row).toBeTruthy();
    expect(row!.counterpartyLabel).toBe('Cold storage');
    expect(row!.counterpartyLabelKind).toBe('wallet');
    expect(row!.counterpartyColor).toBe('indigo');
  });

  it('hideRentOverhead=true also hides EXTEND_LOOKUP_TABLE legs', async () => {
    // Seed an ALT-extend leg alongside the existing manual TRANSFER.
    await request(app)
      .post('/api/transfers')
      .set('Authorization', `Bearer ${token}`)
      .send({
        walletId,
        direction: 'out',
        amount: '0.00178176',
        amountRaw: '1781760',
        mint: 'So11111111111111111111111111111111111111111',
        symbol: 'SOL',
        decimals: 9,
        type: 'EXTEND_LOOKUP_TABLE',
        fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
        toAddress: 'OtherWallet1111111111111111111111111111111',
        signature: 'manual-test-alt-extend',
      })
      .expect(201);

    const visible = await request(app)
      .get('/api/transfers')
      .set('Authorization', `Bearer ${token}`);
    expect(visible.status).toBe(200);
    const visibleTypes = (visible.body.data as { type: string }[]).map((t) => t.type);
    expect(visibleTypes).toContain('EXTEND_LOOKUP_TABLE');

    const hidden = await request(app)
      .get('/api/transfers?hideRentOverhead=true')
      .set('Authorization', `Bearer ${token}`);
    expect(hidden.status).toBe(200);
    const hiddenTypes = (hidden.body.data as { type: string }[]).map((t) => t.type);
    expect(hiddenTypes).not.toContain('EXTEND_LOOKUP_TABLE');
    expect(hiddenTypes).toContain('TRANSFER');
  });

  it('hideRentOverhead=true also hides Jito per-epoch housekeeping (tip receiver changes, TDA rent)', async () => {
    for (const [type, direction, sig] of [['CHANGE_TIP_RECEIVER', 'in', 'manual-ctr'], ['INIT_TIP_DISTRIBUTION_ACCOUNT', 'out', 'manual-init-tda']] as const) {
      await request(app)
        .post('/api/transfers')
        .set('Authorization', `Bearer ${token}`)
        .send({
          walletId, direction, amount: '0.00150368', amountRaw: '1503680', mint: 'So11111111111111111111111111111111111111111', symbol: 'SOL', decimals: 9, type,
          fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT', toAddress: 'OtherWallet1111111111111111111111111111111', signature: sig,
        })
        .expect(201);
    }
    const visible = await request(app).get('/api/transfers').set('Authorization', `Bearer ${token}`);
    expect((visible.body.data as { type: string }[]).map((t) => t.type)).toEqual(expect.arrayContaining(['CHANGE_TIP_RECEIVER', 'INIT_TIP_DISTRIBUTION_ACCOUNT']));
    const hidden = await request(app).get('/api/transfers?hideRentOverhead=true').set('Authorization', `Bearer ${token}`);
    const hiddenTypes = (hidden.body.data as { type: string }[]).map((t) => t.type);
    expect(hiddenTypes).not.toContain('CHANGE_TIP_RECEIVER');
    expect(hiddenTypes).not.toContain('INIT_TIP_DISTRIBUTION_ACCOUNT');
    expect(hiddenTypes).toContain('TRANSFER');
  });

  it('hideRentOverhead=true also hides VALIDATOR_UNRECONCILED rows in the ledger', async () => {
    await request(app).post('/api/transfers').set('Authorization', `Bearer ${token}`).send({
      walletId, direction: 'out', amount: '0.05', amountRaw: '50000000', mint: 'So11111111111111111111111111111111111111111', symbol: 'SOL', decimals: 9,
      type: 'VALIDATOR_UNRECONCILED', fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT', toAddress: '', signature: 'epoch:900:VALIDATOR_UNRECONCILED:BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
    }).expect(201);
    const visible = await request(app).get('/api/transfers').set('Authorization', `Bearer ${token}`);
    expect((visible.body.data as { type: string }[]).map((t) => t.type)).toContain('VALIDATOR_UNRECONCILED');
    const hidden = await request(app).get('/api/transfers?hideRentOverhead=true').set('Authorization', `Bearer ${token}`);
    expect((hidden.body.data as { type: string }[]).map((t) => t.type)).not.toContain('VALIDATOR_UNRECONCILED');
  });

  // Real reproducer for the wFOGO-style swap that was leaking through the
  // old `BOTH sides USD > $1` filter: USDC out has a known price but the
  // in-mint (wFOGO) has price_usd = NULL, so the old SUM(in × price) was
  // $0. Each leg is seeded directly so we don't need a price feed.
  it('hideSwap=true hides a swap whose in-leg has NULL price (long-tail mint)', async () => {
    const swapSig = 'manual-swap-unpriced';
    await request(app).post('/api/transfers').set('Authorization', `Bearer ${token}`).send({
      walletId, direction: 'out', amount: '2000', amountRaw: '2000000000',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', decimals: 6,
      type: 'SWAP',
      fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      toAddress: 'Aggregator11111111111111111111111111111111',
      signature: swapSig, priceUsd: '1',
    }).expect(201);
    await request(app).post('/api/transfers').set('Authorization', `Bearer ${token}`).send({
      walletId, direction: 'in', amount: '57716.751941281', amountRaw: '57716751941281',
      mint: 'FogoWVkKbu7K5TE23B7VvpuSNbjV2HKpBm8hNaVY6Rkg', symbol: 'wFOGO', decimals: 9,
      type: 'SWAP',
      fromAddress: 'Aggregator11111111111111111111111111111111',
      toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      signature: swapSig, // priceUsd intentionally omitted — NULL price
    }).expect(201);

    const r = await request(app).get('/api/transfers?hideSwap=true').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    const sigs = (r.body.data as { signature: string }[]).map((t) => t.signature);
    expect(sigs).not.toContain(swapSig);
  });

  // Asymmetric SWAP: LST minted into a freshly-created ATA, with only an
  // ATA-rent SOL leg on the out side. Must remain visible even with
  // hideSwap=true — this is economically a deposit, not a swap.
  it('hideSwap=true keeps asymmetric SWAPs (LST mint into fresh ATA)', async () => {
    const asymmSig = 'manual-swap-asymmetric-lst';
    await request(app).post('/api/transfers').set('Authorization', `Bearer ${token}`).send({
      walletId, direction: 'in', amount: '55', amountRaw: '55000000000',
      mint: '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn', symbol: 'JitoSOL', decimals: 9,
      type: 'SWAP',
      fromAddress: 'JitoStakePool111111111111111111111111111111',
      toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      signature: asymmSig, priceUsd: '100',
    }).expect(201);
    await request(app).post('/api/transfers').set('Authorization', `Bearer ${token}`).send({
      walletId, direction: 'out', amount: '0.00203928', amountRaw: '2039280',
      mint: 'So11111111111111111111111111111111111111111', symbol: 'SOL', decimals: 9,
      type: 'SWAP',
      fromAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      toAddress: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      signature: asymmSig, priceUsd: '100',
    }).expect(201);

    const r = await request(app).get('/api/transfers?hideSwap=true').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    const sigs = (r.body.data as { signature: string }[]).map((t) => t.signature);
    expect(sigs).toContain(asymmSig);
  });
});
