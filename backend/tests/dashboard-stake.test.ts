import { describe, it, expect, beforeEach } from 'vitest';
import bs58 from 'bs58';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets } from '../src/db/schema.js';
import { getStake } from '../src/services/dashboard.js';
import { _resetStakeCacheForTests } from '../src/adapters/stake-accounts.js';

const VOTER_A = 'GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ';
const VOTER_B = '7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2';
const ADDR_W = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const SOMEONE = '5tzFkiKscXHK5ZXCGbXbH4PJJjmpAj7yjt4hN8Hp7zqU';
const U64_MAX = 0xffffffffffffffffn;

function encodeStakeAccount(opts: {
  voter: string | null;
  withdrawer: string;
  stakeLamports?: bigint;
  activationEpoch?: bigint;
  deactivationEpoch?: bigint;
}): string {
  const buf = Buffer.alloc(200);
  buf.writeUInt32LE(opts.voter ? 2 : 1, 0);
  buf.writeBigUInt64LE(2_282_880n, 4);
  Buffer.from(bs58.decode(SOMEONE)).copy(buf, 12);
  Buffer.from(bs58.decode(opts.withdrawer)).copy(buf, 44);
  if (opts.voter) {
    Buffer.from(bs58.decode(opts.voter)).copy(buf, 124);
    buf.writeBigUInt64LE(opts.stakeLamports ?? 1_000_000_000n, 156);
    buf.writeBigUInt64LE(opts.activationEpoch ?? 700n, 164);
    buf.writeBigUInt64LE(opts.deactivationEpoch ?? U64_MAX, 172);
  }
  return buf.toString('base64');
}

function rpcMock(stakes: { voter: string | null; lamports: bigint; deactivationEpoch?: bigint }[]) {
  return (async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as { method: string };
    if (body.method === 'getEpochInfo') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { epoch: 800 } }), { status: 200 });
    }
    if (body.method === 'getProgramAccounts') {
      const accounts = stakes.map((s, i) => ({
        pubkey: `Stake${i}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
        account: {
          data: [
            encodeStakeAccount({
              voter: s.voter, withdrawer: ADDR_W,
              stakeLamports: s.lamports,
              deactivationEpoch: s.deactivationEpoch,
            }),
            'base64',
          ],
          lamports: Number(s.lamports + 2_282_880n),
        },
      }));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: accounts }), { status: 200 });
    }
    return new Response('null', { status: 200 });
  }) as unknown as typeof fetch;
}

let userId = '';
let walletId = '';

beforeEach(async () => {
  _resetStakeCacheForTests();
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 's@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: ADDR_W, label: 'Main', color: 'slate' }).returning();
  walletId = w!.id;
});

describe('getStake', () => {
  it('aggregates active + deactivating + inactive across user wallets', async () => {
    const out = await getStake(userId, undefined, {
      fetchOpts: { fetchImpl: rpcMock([
        { voter: VOTER_A, lamports: 12_000_000_000n },                          // active
        { voter: VOTER_B, lamports: 5_000_000_000n },                           // active
        { voter: VOTER_A, lamports: 3_000_000_000n, deactivationEpoch: 800n },  // deactivating
        { voter: VOTER_A, lamports: 1_000_000_000n, deactivationEpoch: 750n },  // inactive
      ]), now: () => 0 },
    });
    expect(out.accounts).toHaveLength(4);
    expect(out.totals.activeSol).toBeCloseTo(17);
    expect(out.totals.deactivatingSol).toBeCloseTo(3);
    expect(out.totals.inactiveSol).toBeCloseTo(1);
    expect(out.totals.activatingSol).toBeCloseTo(0);
    // byValidator: VOTER_A has 12 + 3 = 15 (active+deactivating), VOTER_B has 5
    expect(out.byValidator).toEqual([
      { voter: VOTER_A, stakeSol: 15 },
      { voter: VOTER_B, stakeSol: 5 },
    ]);
  });

  it('filters by walletIds', async () => {
    // Walt A (this) and a second wallet B
    const db = getDb();
    const [w2] = await db.insert(wallets).values({
      userId, address: '7tWGtEwEPLeC8E5Hmg25qMYdE9aGxKf17fH56yzJ8L8m',
      label: 'B', color: 'amber',
    }).returning();
    // Selecting only walletId (the seed one) should not look up wallet B's address.
    const out = await getStake(userId, [walletId], {
      fetchOpts: { fetchImpl: rpcMock([{ voter: VOTER_A, lamports: 1_000_000_000n }]), now: () => 0 },
    });
    expect(out.accounts).toHaveLength(1);
    expect(out.accounts[0]!.walletId).toBe(walletId);
    expect(w2!.id).not.toBe(walletId);
  });

  it('returns zero totals for a user with no wallets', async () => {
    const db = getDb();
    const [u2] = await db.insert(users).values({ email: 'x@example.com', passwordHash: 'x' }).returning();
    const out = await getStake(u2!.id);
    expect(out.accounts).toEqual([]);
    expect(out.totals.activeSol).toBe(0);
  });
});
