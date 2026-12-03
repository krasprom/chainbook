/**
 * 3.6 golden: hideSwap=true hides only SYMMETRIC swaps (both directions carry
 * a non-rent leg) and keeps asymmetric LST-deposit "swaps" (one real in-leg +
 * a sub-cent SOL rent out) visible. Locks the observable filter behavior so the
 * NOT EXISTS antijoin rewrite is provably equivalent.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

const SOL = 'So11111111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const JSOL = '7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn';

let token = '';
let app: ReturnType<typeof createApp>;
let userId = '';
let walletId = '';

async function leg(o: { sig: string; dir: 'in' | 'out'; mint: string; amount: string }): Promise<void> {
  await getDb().insert(transfers).values({
    userId, walletId, signature: o.sig, blockTime: new Date('2025-06-01T00:00:00Z'),
    direction: o.dir, fromAddress: 'X', toAddress: 'Y', mint: o.mint, symbol: 'T',
    amount: o.amount, amountRaw: o.amount, decimals: 9, type: 'SWAP',
    priceUsd: null, blockchain: 'solana', source: 'manual',
  });
}

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  app = createApp();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'hs@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'Y', label: 'W', internal: true }).returning({ id: wallets.id });
  walletId = w!.id;
  token = signToken({ userId, email: 'hs@test.local' }, 0);

  // Symmetric swap: USDC out + JSOL in (both real legs) → hidden by hideSwap.
  await leg({ sig: 'symm', dir: 'out', mint: USDC, amount: '100' });
  await leg({ sig: 'symm', dir: 'in', mint: JSOL, amount: '5' });
  // Asymmetric LST-deposit "swap": 55 JSOL in + 0.002 SOL rent out → stays visible.
  await leg({ sig: 'asym', dir: 'in', mint: JSOL, amount: '55' });
  await leg({ sig: 'asym', dir: 'out', mint: SOL, amount: '0.002' });
});

describe('hideSwap filter (NOT EXISTS antijoin)', () => {
  it('without hideSwap, all four legs are present', async () => {
    const res = await request(app).get('/api/transfers?limit=250').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const sigs = (res.body.data as Array<{ signature: string }>).map((r) => r.signature).sort();
    expect(sigs).toEqual(['asym', 'asym', 'symm', 'symm']);
  });

  it('hideSwap=true hides the symmetric swap, keeps the asymmetric deposit', async () => {
    const res = await request(app).get('/api/transfers?hideSwap=true&limit=250').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const sigs = (res.body.data as Array<{ signature: string }>).map((r) => r.signature);
    expect(sigs.every((s) => s === 'asym')).toBe(true);
    expect(sigs).toHaveLength(2);
  });
});
