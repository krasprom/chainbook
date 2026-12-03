/**
 * Integration tests for configuration endpoints: categories, category-trees, rules.
 * Verifies that rules toggle behaviour drives transfer listings.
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

async function manualTransfer(
  token: string,
  walletId: string,
  type: string,
  amount: string,
  priceUsd?: string,
  opts: { direction?: 'in' | 'out'; signature?: string; mint?: string; symbol?: string } = {},
): Promise<string> {
  const direction = opts.direction ?? 'in';
  const res = await request(app)
    .post('/api/transfers')
    .set('Authorization', `Bearer ${token}`)
    .send({
      walletId,
      direction,
      amount,
      amountRaw: amount,
      mint: opts.mint ?? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: opts.symbol ?? 'USDC',
      decimals: 0,
      type,
      fromAddress: 'OtherWallet1111111111111111111111111111111',
      toAddress: 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT',
      signature: opts.signature ?? `manual-${type}-${amount}-${Math.random()}`,
      priceUsd: priceUsd ?? '1',
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('category trees & categories CRUD', () => {
  let token = '';

  beforeAll(async () => {
    token = await registerAndAuth('cat@example.com');
  });

  it('returns the seeded trees on register', async () => {
    const res = await request(app)
      .get('/api/category-trees')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body.some((t: { name: string }) => t.name === 'Balance Sheet')).toBe(true);
  });

  it('creates a custom tree, then a parent + child category', async () => {
    const tRes = await request(app)
      .post('/api/category-trees')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'My Cats', treeType: 'custom' });
    expect(tRes.status).toBe(201);
    const treeId = tRes.body.id;

    const parentRes = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${token}`)
      .send({ treeId, name: 'Income' });
    expect(parentRes.status).toBe(201);

    const childRes = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${token}`)
      .send({ treeId, parentId: parentRes.body.id, name: 'Salary' });
    expect(childRes.status).toBe(201);
    expect(childRes.body.parentId).toBe(parentRes.body.id);

    // Tree listing should now include both as nested
    const listRes = await request(app)
      .get('/api/category-trees')
      .set('Authorization', `Bearer ${token}`);
    const tree = listRes.body.find((t: { id: string }) => t.id === treeId);
    expect(tree.categories).toHaveLength(1);
    expect(tree.categories[0].children).toHaveLength(1);
    expect(tree.categories[0].children[0].name).toBe('Salary');
  });

  it('assigns categories to a transfer via PUT /api/transfers/:id', async () => {
    const walletId = await createWallet(token, 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT');
    const transferId = await manualTransfer(token, walletId, 'TRANSFER', '100');

    // create a category to assign
    const treeRes = await request(app)
      .post('/api/category-trees')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 't', treeType: 'custom' });
    const catRes = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${token}`)
      .send({ treeId: treeRes.body.id, name: 'Tagged' });

    const updRes = await request(app)
      .put(`/api/transfers/${transferId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ categoryIds: [catRes.body.id] });
    expect(updRes.status).toBe(200);
    expect(updRes.body.categories).toHaveLength(1);
    expect(updRes.body.categories[0].name).toBe('Tagged');
  });
});

describe('rules engine', () => {
  let token = '';
  let walletId = '';

  beforeAll(async () => {
    token = await registerAndAuth('rules@example.com');
    walletId = await createWallet(token, 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT');
    await manualTransfer(token, walletId, 'TRANSFER', '100', '1');
    await manualTransfer(token, walletId, 'FEE', '0.001', '1');
    await manualTransfer(token, walletId, 'BUY_NFT', '50', '1');
    await manualTransfer(token, walletId, 'SOL_TRANSFER', '10', '1');
    // Symmetric SWAP — paired in/out legs of equivalent USD on the same
    // signature. hideSwap=true should drop both rows (this is the noise
    // the toggle exists to clean up).
    await manualTransfer(token, walletId, 'SWAP', '25', '1', {
      direction: 'in',
      signature: 'symmetric-swap-1',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: 'USDC',
    });
    await manualTransfer(token, walletId, 'SWAP', '25', '1', {
      direction: 'out',
      signature: 'symmetric-swap-1',
      mint: 'So11111111111111111111111111111111111111111',
      symbol: 'SOL',
    });
    // Asymmetric SWAP — Helius re-typed an INITIALIZE_ACCOUNT mint to
    // SWAP, but economically the user only RECEIVED tokens (the only
    // out-leg is dust rent < $1). hideSwap=true must keep this visible.
    await manualTransfer(token, walletId, 'SWAP', '50', '1', {
      direction: 'in',
      signature: 'asymmetric-swap-1',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      symbol: 'USDC',
    });
  });

  async function rulesByType(): Promise<Record<string, { id: string; enabled: boolean; config: unknown }>> {
    const res = await request(app)
      .get('/api/rules')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const out: Record<string, { id: string; enabled: boolean; config: unknown }> = {};
    for (const r of res.body) out[r.ruleType] = r;
    return out;
  }

  async function listTransferTotal(): Promise<number> {
    const res = await request(app)
      .get('/api/transfers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    return res.body.total as number;
  }

  it('hide_fee is no longer a global rule (replaced by local Transfers toggle)', async () => {
    const rules = await rulesByType();
    expect(rules['hide_fee']).toBeUndefined();
  });

  it('?hideFee=true filters out FEE rows', async () => {
    const allRes = await request(app)
      .get('/api/transfers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    const filteredRes = await request(app)
      .get('/api/transfers?limit=100&hideFee=true')
      .set('Authorization', `Bearer ${token}`);
    expect(filteredRes.body.total).toBeLessThanOrEqual(allRes.body.total);
    const hasFee = filteredRes.body.data.some((r: { type: string }) => r.type === 'FEE');
    expect(hasFee).toBe(false);
  });

  it('?hideSwap=true filters out symmetric SWAPs but keeps asymmetric ones', async () => {
    const allRes = await request(app)
      .get('/api/transfers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    const filteredRes = await request(app)
      .get('/api/transfers?limit=100&hideSwap=true')
      .set('Authorization', `Bearer ${token}`);

    // Total drops by exactly the 2 symmetric-swap legs.
    expect(filteredRes.body.total).toBe(allRes.body.total - 2);

    // The asymmetric SWAP row (sig 'asymmetric-swap-1') must remain
    // visible — it's a one-sided receive (e.g. INITIALIZE_ACCOUNT
    // mint), economically a deposit, not noise.
    const remainingSwaps = filteredRes.body.data.filter(
      (r: { type: string }) => r.type === 'SWAP',
    );
    expect(remainingSwaps).toHaveLength(1);
    expect(remainingSwaps[0].signature).toBe('asymmetric-swap-1');
  });

  it('hide_nft is enabled by default and removes NFT-typed rows', async () => {
    const baseline = await listTransferTotal();
    const rules = await rulesByType();
    expect(rules['hide_nft']!.enabled).toBe(true);

    await request(app)
      .put(`/api/rules/${rules['hide_nft']!.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: false });
    expect(await listTransferTotal()).toBe(baseline + 1);

    await request(app)
      .put(`/api/rules/${rules['hide_nft']!.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: true });
    expect(await listTransferTotal()).toBe(baseline);
  });

  it('group_transfers is enabled by default — TRANSFER rows carry groupLabel', async () => {
    const rules = await rulesByType();
    expect(rules['group_transfers']!.enabled).toBe(true);

    const res = await request(app)
      .get('/api/transfers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    const transferRow = res.body.data.find(
      (r: { type: string }) => r.type === 'TRANSFER' || r.type === 'SOL_TRANSFER',
    );
    expect(transferRow.groupLabel).toBe('TRANSFER');
  });

  it('hide_below_amount is OFF by default and only fires when explicitly enabled', async () => {
    const rules = await rulesByType();
    expect(rules['hide_below_amount']!.enabled).toBe(false);
  });

  it('hide_below_amount filters small-USD transfers when threshold > 0', async () => {
    // Add a sub-cent transfer
    await manualTransfer(token, walletId, 'TRANSFER', '0.001', '1'); // $0.001
    const rules = await rulesByType();
    await request(app)
      .put(`/api/rules/${rules['hide_below_amount']!.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: true, config: { threshold_usd: 0.01 } });
    const res = await request(app)
      .get('/api/transfers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    const tooSmall = res.body.data.filter((r: { amount: string; priceUsd: string | null }) => {
      if (!r.priceUsd) return false;
      return Number(r.amount) * Number(r.priceUsd) < 0.01;
    });
    expect(tooSmall).toHaveLength(0);
  });
});
