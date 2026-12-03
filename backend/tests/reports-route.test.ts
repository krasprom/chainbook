import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

const SOL = 'So11111111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
function makeFetch(price: number | null) {
  return (async () => {
    const coins = price === null ? {} : { [`solana:${WIF}`]: { price, confidence: 0.99 } };
    return new Response(JSON.stringify({ coins }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

let app: ReturnType<typeof createApp>;
let token = '';
let walletId = '';
let otherWalletId = '';
let userId = '';

let prevPricesFlag: string | undefined;
beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  // resolve-price routes drive prefetchPrices via an injected fetchImpl — opt
  // back into network mode that the global setup.ts pins off.
  prevPricesFlag = process.env['PRICES_NETWORK_ENABLED'];
  process.env['PRICES_NETWORK_ENABLED'] = 'true';
  await setupTestDb();
  app = createApp();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'tax@example.com', passwordHash: 'x' }).returning();
  const [other] = await db.insert(users).values({ email: 'other@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  token = signToken({ userId: u!.id, email: u!.email });
  const [w] = await db.insert(wallets).values({ userId: u!.id, address: 'Aaa', label: 'Main wallet', color: 'slate' }).returning();
  const [ow] = await db.insert(wallets).values({ userId: other!.id, address: 'Bbb', label: 'Theirs', color: 'slate' }).returning();
  walletId = w!.id;
  otherWalletId = ow!.id;

  await db.insert(transfers).values([
    {
      userId: u!.id, walletId: w!.id, signature: 'swap1',
      blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'out',
      fromAddress: 'X', toAddress: 'JUP', mint: SOL, symbol: 'SOL',
      amount: '1.5', amountRaw: '1500000000', decimals: 9, type: 'SWAP',
      priceUsd: '150', blockchain: 'solana', source: 'manual',
    },
    {
      userId: u!.id, walletId: w!.id, signature: 'swap1',
      blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'in',
      fromAddress: 'JUP', toAddress: 'X', mint: USDC, symbol: 'USDC',
      amount: '225', amountRaw: '225000000', decimals: 6, type: 'SWAP',
      priceUsd: '1', blockchain: 'solana', source: 'manual',
    },
    {
      userId: u!.id, walletId: w!.id, signature: 'old1',
      blockTime: new Date('2024-12-31T10:00:00Z'), direction: 'in',
      fromAddress: 'Y', toAddress: 'X', mint: USDC, symbol: 'USDC',
      amount: '10', amountRaw: '10000000', decimals: 6, type: 'TRANSFER',
      priceUsd: '1', blockchain: 'solana', source: 'manual',
    },
  ]);
});

afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => { if (prevPricesFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevPricesFlag; });

describe('GET /api/reports/export', () => {
  it('requires auth', async () => {
    const res = await request(app).get('/api/reports/export');
    expect(res.status).toBe(401);
  });

  it('returns a Koinly CSV attachment for the tax year', async () => {
    const res = await request(app)
      .get('/api/reports/export?format=koinly&year=2025')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('chainbook-koinly-Main_wallet-2025.csv');
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('Date,Sent Amount,Sent Currency,Received Amount,Received Currency,Fee Amount,Fee Currency,Net Worth Amount,Net Worth Currency,Label,Description,TxHash');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('swap');
    expect(lines[1]).toContain('swap1');
  });

  it('rejects year + from/to together', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2025&from=2025-01-01')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('rejects an unknown format', async () => {
    const res = await request(app)
      .get('/api/reports/export?format=nope')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('forbids exporting another user\'s wallet', async () => {
    const res = await request(app)
      .get(`/api/reports/export?walletIds=${otherWalletId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('returns caveats as JSON when caveats=1', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2025&caveats=1')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(Array.isArray(res.body.caveats)).toBe(true);
  });

  it('returns a header-only file with caveat count 0 for an empty period', async () => {
    const res = await request(app)
      .get('/api/reports/export?year=2030')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-chainbook-caveats']).toBe('0');
    expect(res.text.split('\r\n')).toHaveLength(1);
  });

  it('accepts a from/to date range and names the file accordingly', async () => {
    const res = await request(app)
      .get('/api/reports/export?from=2025-01-01&to=2025-12-31')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('2025-01-01_2025-12-31');
    // the swap row (2025-06-01) is inside the range
    expect(res.text).toContain('swap1');
  });

  it('includes transactions on the inclusive `to` day', async () => {
    // to=2025-06-01 must include the 2025-06-01T10:00 swap (not drop the day)
    const res = await request(app)
      .get('/api/reports/export?from=2025-06-01&to=2025-06-01')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('swap1');
  });

  it('rejects a malformed date (header-injection / invalid date guard)', async () => {
    const res = await request(app)
      .get('/api/reports/export?from=' + encodeURIComponent('x".csv; type=application/javascript'))
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });
});

describe('POST /api/reports/resolve-price', () => {
  it('rejects an invalid signature or mint', async () => {
    const res = await request(app)
      .post('/api/reports/resolve-price')
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: 'short', mint: 'x' });
    expect(res.status).toBe(400);
  });

  it('backfills the price for a matching transfer', async () => {
    const sig = 'R'.repeat(80);
    await getDb().insert(transfers).values({
      userId, walletId, signature: sig,
      blockTime: new Date('2025-07-01T10:00:00Z'), direction: 'in',
      fromAddress: 'X', toAddress: 'Y', mint: WIF, symbol: 'WIF',
      amount: '500', amountRaw: '500', decimals: 6, type: 'TRANSFER',
      priceUsd: null, blockchain: 'solana', source: 'manual',
    });
    vi.stubGlobal('fetch', makeFetch(0.0123));
    const res = await request(app)
      .post('/api/reports/resolve-price')
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: sig, mint: WIF });
    expect(res.status).toBe(200);
    expect(res.body.resolved).toBe(1);
    expect(res.body.priceUsd).toBe('0.0123');
  });

  it('returns resolved 0 when no transfer matches', async () => {
    const res = await request(app)
      .post('/api/reports/resolve-price')
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: 'Z'.repeat(80), mint: WIF });
    expect(res.status).toBe(200);
    expect(res.body.resolved).toBe(0);
  });
});

describe('GET /api/reports/missing-prices', () => {
  beforeAll(async () => {
    const db = getDb();
    await db.insert(transfers).values([
      {
        userId, walletId, signature: 'mp_resolvable',
        blockTime: new Date('2025-07-01T10:00:00Z'), direction: 'in',
        fromAddress: 'Z', toAddress: 'X', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: null, blockchain: 'solana', source: 'manual',
      },
      {
        userId, walletId, signature: 'mp_spam',
        blockTime: new Date('2025-07-02T10:00:00Z'), direction: 'in',
        fromAddress: 'Z', toAddress: 'X', mint: WIF, symbol: 'SPAMCOIN',
        amount: '1', amountRaw: '1', decimals: 0, type: 'TRANSFER',
        priceUsd: null, isSpam: true, blockchain: 'solana', source: 'manual',
      },
    ]);
  });

  it('counts only resolvable unpriced rows and returns a sample', async () => {
    const res = await request(app)
      .get('/api/reports/missing-prices')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.sample).toHaveLength(1);
    expect(res.body.sample[0]).toMatchObject({ signature: 'mp_resolvable', mint: WIF, symbol: 'WIF', amount: '100' });
    // Full uncapped pull-targets — lightweight {signature, mint} only.
    expect(res.body.targets).toEqual([{ signature: 'mp_resolvable', mint: WIF }]);
    expect(res.body.targets).toHaveLength(res.body.count);
    expect(Object.keys(res.body.targets[0]).sort()).toEqual(['mint', 'signature']);
  });

  it('respects the period filter', async () => {
    const res = await request(app)
      .get('/api/reports/missing-prices?year=2024')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(0);
  });

  it('rejects wallets the user does not own', async () => {
    const res = await request(app)
      .get(`/api/reports/missing-prices?walletIds=${otherWalletId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});

describe('GET /api/reports/export?format=us-8949&caveats=1 — $0-basis breakdown', () => {
  let gainsToken = '';
  let gainsWallet = '';
  beforeAll(async () => {
    const db = getDb();
    const [gu] = await db.insert(users).values({ email: 'gains@example.com', passwordHash: 'x' }).returning();
    gainsToken = signToken({ userId: gu!.id, email: gu!.email });
    const [gw] = await db.insert(wallets).values({ userId: gu!.id, address: 'Ggg', label: 'Gains', color: 'slate' }).returning();
    gainsWallet = gw!.id;
    // Acquire WIF with NO price (→ a resolvable zero_basis under fmv), then
    // dispose it at a known price so a $0-basis disposal row is produced.
    await db.insert(transfers).values([
      {
        userId: gu!.id, walletId: gw!.id, signature: 'g_buy',
        blockTime: new Date('2025-03-01T10:00:00Z'), direction: 'in',
        fromAddress: 'EXT', toAddress: 'G', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: null, blockchain: 'solana', source: 'manual',
      },
      {
        userId: gu!.id, walletId: gw!.id, signature: 'g_sell',
        blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'out',
        fromAddress: 'G', toAddress: 'EXT', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: '2', blockchain: 'solana', source: 'manual',
      },
    ]);
  });

  it('returns resolvableCount alongside the $0-basis count', async () => {
    const res = await request(app)
      .get(`/api/reports/export?format=us-8949&year=2025&untrackedIn=fmv&walletIds=${gainsWallet}&caveats=1`)
      .set('Authorization', `Bearer ${gainsToken}`);
    expect(res.status).toBe(200);
    expect(res.body.zeroBasis.count).toBeGreaterThanOrEqual(1);
    // The unpriced WIF acquisition is symbol-bearing → price-resolvable.
    expect(res.body.zeroBasis.resolvableCount).toBeGreaterThanOrEqual(1);
    // Resolvable can never exceed the total.
    expect(res.body.zeroBasis.resolvableCount).toBeLessThanOrEqual(res.body.zeroBasis.count);
    // Full deduped pull-targets for the resolvable zero_basis caveats.
    expect(Array.isArray(res.body.zeroBasis.targets)).toBe(true);
    expect(res.body.zeroBasis.targets.length).toBe(res.body.zeroBasis.resolvableCount);
    expect(res.body.zeroBasis.targets.length).toBeGreaterThan(0);
    for (const t of res.body.zeroBasis.targets) {
      expect(Object.keys(t).sort()).toEqual(['mint', 'signature']);
      expect(typeof t.signature).toBe('string');
      expect(typeof t.mint).toBe('string');
    }
  });
});

describe('GET /api/reports/export — gains jurisdiction gate (UK enabled / CH disabled)', () => {
  let jToken = '';
  let jWallet = '';
  beforeAll(async () => {
    const db = getDb();
    const [ju] = await db.insert(users).values({ email: 'jurisdiction@example.com', passwordHash: 'x' }).returning();
    jToken = signToken({ userId: ju!.id, email: ju!.email });
    const [jw] = await db.insert(wallets).values({ userId: ju!.id, address: 'Jjj', label: 'Juris', color: 'slate' }).returning();
    jWallet = jw!.id;
    // A priced acquisition + a priced disposal → one clean realized disposal,
    // so the Section 104 export has at least one row.
    await db.insert(transfers).values([
      {
        userId: ju!.id, walletId: jw!.id, signature: 'j_buy',
        blockTime: new Date('2025-02-01T10:00:00Z'), direction: 'in',
        fromAddress: 'EXT', toAddress: 'J', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: '1', blockchain: 'solana', source: 'manual',
      },
      {
        userId: ju!.id, walletId: jw!.id, signature: 'j_sell',
        blockTime: new Date('2025-06-01T10:00:00Z'), direction: 'out',
        fromAddress: 'J', toAddress: 'EXT', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: '2', blockchain: 'solana', source: 'manual',
      },
    ]);
  });

  it('UK SA108 is enabled — returns the gains export, not 501', async () => {
    const res = await request(app)
      .get(`/api/reports/export?format=uk-sa108&year=2025&walletIds=${jWallet}`)
      .set('Authorization', `Bearer ${jToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    // SA108-specific column proves the Section 104 formatter ran (not a stub).
    const header = res.text.split('\r\n')[0];
    expect(header).toContain('Matching Rule');
    // The 2025 WIF disposal is realized in-range → a data row beyond the header.
    expect(res.text.split('\r\n').length).toBeGreaterThan(1);
  });

  it('CH valuation is still disabled — returns 501', async () => {
    const res = await request(app)
      .get(`/api/reports/export?format=ch-valuation&year=2025&walletIds=${jWallet}`)
      .set('Authorization', `Bearer ${jToken}`);
    expect(res.status).toBe(501);
  });
});
