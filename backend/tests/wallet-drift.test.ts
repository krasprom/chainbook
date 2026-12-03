import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import {
  getWalletDriftForUser,
  DRIFT_THRESHOLD_SOL,
} from '../src/services/wallet-drift.js';
import { _resetOnchainBalanceCacheForTests } from '../src/adapters/onchain-balances.js';

const SOL = 'So11111111111111111111111111111111111111111';

let userId = '';
const walletAddr = (n: number) => `WalletAddr${'1'.repeat(40 - String(n).length)}${n}`;

beforeEach(async () => {
  _resetOnchainBalanceCacheForTests();
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'd@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
});

async function seedWallet(idx: number, label: string): Promise<string> {
  const [w] = await getDb()
    .insert(wallets)
    .values({ userId, address: walletAddr(idx), label, color: 'slate' })
    .returning();
  return w!.id;
}

async function tx(walletId: string, amount: string, direction: 'in' | 'out', when: string) {
  await getDb().insert(transfers).values({
    userId,
    walletId,
    signature: `sig-${walletId.slice(0, 8)}-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date(when),
    direction,
    fromAddress: 'X',
    toAddress: 'Y',
    mint: SOL,
    symbol: 'SOL',
    amount,
    amountRaw: String(Math.round(Number(amount) * 1e9)),
    decimals: 9,
    type: 'TRANSFER',
    blockchain: 'solana',
    source: 'manual',
  });
}

/** RPC mock that returns a per-address SOL balance map. */
function rpcWithBalances(byAddress: Record<string, number>): typeof fetch {
  return (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as {
      method: string;
      params?: unknown[];
    };
    let result: unknown = null;
    if (body.method === 'getBalance') {
      const addr = body.params?.[0] as string;
      result = { value: Math.round((byAddress[addr] ?? 0) * 1e9) };
    } else if (body.method === 'getTokenAccountsByOwner') {
      result = { value: [] };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('getWalletDriftForUser', () => {
  it('returns one row per wallet, with hasDrift=false when DB matches on-chain', async () => {
    const wid = await seedWallet(1, 'Match');
    await tx(wid, '5', 'in',  '2026-04-01T00:00:00Z');
    await tx(wid, '2', 'out', '2026-04-02T00:00:00Z');
    // Reconstructed = 3 SOL.

    const r = await getWalletDriftForUser(userId, {
      fetchImpl: rpcWithBalances({ [walletAddr(1)]: 3 }),
      now: () => 0,
    });

    expect(r).toHaveLength(1);
    expect(r[0]!.reconstructedSol).toBeCloseTo(3);
    expect(r[0]!.onchainSol).toBeCloseTo(3);
    expect(r[0]!.hasDrift).toBe(false);
  });

  it('flags hasDrift=true when reconstruction undercounts (real Salary case shape)', async () => {
    const wid = await seedWallet(2, 'Salary');
    // Same shape as the production bug: DB shows +16.5 net, but a 3 SOL
    // outflow leg got dropped on ON CONFLICT, so reality is 13.5.
    await tx(wid, '20', 'in',  '2026-03-01T00:00:00Z');
    await tx(wid, '3.5', 'out', '2026-03-15T00:00:00Z');

    const r = await getWalletDriftForUser(userId, {
      fetchImpl: rpcWithBalances({ [walletAddr(2)]: 13.5 }),
      now: () => 0,
    });

    expect(r).toHaveLength(1);
    expect(r[0]!.reconstructedSol).toBeCloseTo(16.5);
    expect(r[0]!.onchainSol).toBeCloseTo(13.5);
    expect(r[0]!.driftSol).toBeCloseTo(-3.0);
    expect(r[0]!.hasDrift).toBe(true);
  });

  it('does NOT flag rent-noise drift below threshold', async () => {
    const wid = await seedWallet(3, 'Tiny');
    await tx(wid, '5', 'in', '2026-04-01T00:00:00Z');
    // Drift below DRIFT_THRESHOLD_SOL — typical rent-rounding noise.
    const r = await getWalletDriftForUser(userId, {
      fetchImpl: rpcWithBalances({ [walletAddr(3)]: 5 - DRIFT_THRESHOLD_SOL / 2 }),
      now: () => 0,
    });
    expect(r[0]!.hasDrift).toBe(false);
  });

  it('INCLUDES spam / blocked / rent-overhead legs in reconstruction', async () => {
    // Drift detector compares against on-chain truth, which includes
    // every lamport movement regardless of how the UI categorises it.
    // Hidden legs (spam dust, ATA-rent overhead) DO move real SOL —
    // excluding them would skew the reconstruction toward false drift
    // alarms (typically by the rent the wallet paid).
    const wid = await seedWallet(4, 'WithHidden');
    await tx(wid, '10', 'in', '2026-04-01T00:00:00Z');
    await getDb().insert(transfers).values({
      userId,
      walletId: wid,
      signature: 'spammy-leg',
      blockTime: new Date('2026-04-02T00:00:00Z'),
      direction: 'in',
      fromAddress: 'spammer',
      toAddress: 'me',
      mint: SOL,
      symbol: 'SOL',
      amount: '0.00001',
      amountRaw: '10000',
      decimals: 9,
      type: 'TRANSFER',
      blockchain: 'solana',
      source: 'manual',
      isSpam: true,
    });

    // On-chain reflects both legs (spam dust really did arrive).
    const r = await getWalletDriftForUser(userId, {
      fetchImpl: rpcWithBalances({ [walletAddr(4)]: 10.00001 }),
      now: () => 0,
    });
    expect(r[0]!.reconstructedSol).toBeCloseTo(10.00001);
    expect(r[0]!.hasDrift).toBe(false);
  });

  it('returns wallets with no transfers as 0/onchain (no drift if onchain≈0)', async () => {
    const wid = await seedWallet(5, 'Empty');
    const r = await getWalletDriftForUser(userId, {
      fetchImpl: rpcWithBalances({ [walletAddr(5)]: 0 }),
      now: () => 0,
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.walletId).toBe(wid);
    expect(r[0]!.reconstructedSol).toBe(0);
    expect(r[0]!.onchainSol).toBe(0);
    expect(r[0]!.hasDrift).toBe(false);
  });
});
