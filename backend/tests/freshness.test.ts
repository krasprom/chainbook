import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, walletDroppedSigs, validators } from '../src/db/schema.js';

// Mock the RPC probe so tests are deterministic and offline — the freshness
// service's own SQL (transfers ∪ wallet_dropped_sigs membership) is what we
// exercise. `mockTip` sets what the "newest on-chain signature" is per case.
const tipMock = vi.fn<[], Promise<string | null>>();
vi.mock('../src/adapters/latest-signature.js', () => ({
  getLatestOnchainSignature: () => tipMock(),
}));

const { getWalletsFreshness } = await import('../src/services/freshness.js');

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let userId = '';
let walletId = '';
const ADDR = 'FreshWallet1111111111111111111111111111111';

async function seed(): Promise<void> {
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'f@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: ADDR, label: 'Main', color: 'slate' })
    .returning();
  walletId = w!.id;
}

async function addTransfer(signature: string): Promise<void> {
  await getDb().insert(transfers).values({
    userId,
    walletId,
    signature,
    blockTime: new Date(),
    direction: 'in',
    fromAddress: 'someone',
    toAddress: ADDR,
    mint: USDC,
    symbol: 'USDC',
    amount: '10',
    amountRaw: '10000000',
    decimals: 6,
    type: 'TRANSFER',
  });
}

function mockTip(sig: string | null): void {
  tipMock.mockResolvedValue(sig);
}

describe('getWalletsFreshness', () => {
  beforeEach(async () => {
    await setupTestDb();
    tipMock.mockReset();
    await seed();
  });

  it('is fresh when the on-chain tip is an ingested transfer', async () => {
    await addTransfer('tip-sig-abc');
    mockTip('tip-sig-abc');
    const r = await getWalletsFreshness(userId);
    expect(r).toEqual([{ walletId, stale: false }]);
  });

  it('is stale when the on-chain tip is not in our ingested set', async () => {
    await addTransfer('old-sig');
    mockTip('brand-new-sig');
    const r = await getWalletsFreshness(userId);
    expect(r).toEqual([{ walletId, stale: true }]);
  });

  it('is fresh when the tip carries no transfer legs but is a known dropped sig', async () => {
    // The regression this design fixes: a vote/compute-only tip signature
    // normalizes to zero transfer rows but IS recorded in wallet_dropped_sigs.
    // A blockTime comparison would flag it stale forever; membership doesn't.
    await addTransfer('some-older-real-sig');
    await getDb().insert(walletDroppedSigs).values({ userId, walletId, signature: 'vote-only-tip' });
    mockTip('vote-only-tip');
    const r = await getWalletsFreshness(userId);
    expect(r).toEqual([{ walletId, stale: false }]);
  });

  it('never cries wolf when the RPC probe returns null (unknown)', async () => {
    await addTransfer('whatever');
    mockTip(null);
    const r = await getWalletsFreshness(userId);
    expect(r).toEqual([{ walletId, stale: false }]);
  });

  it('never probes validator vote/identity wallets', async () => {
    const db = getDb();
    const VOTE = 'FreshVote1111111111111111111111111111111111';
    const [v] = await db.insert(validators).values({ userId, voteAddress: VOTE, identityAddress: 'FreshIdent111111111111111111111111111111111', label: 'V' }).returning();
    await db.insert(wallets).values({ userId, address: VOTE, label: 'V', kind: 'validator_vote', validatorId: v!.id });
    await addTransfer('tip-sig-abc');
    mockTip('tip-sig-abc');
    const r = await getWalletsFreshness(userId);
    expect(r).toEqual([{ walletId, stale: false }]);
    expect(tipMock).toHaveBeenCalledTimes(1);
  });

  it('returns an empty array for a user with no wallets', async () => {
    const db = getDb();
    const [u2] = await db.insert(users).values({ email: 'nowallets@x.com', passwordHash: 'x' }).returning();
    const r = await getWalletsFreshness(u2!.id);
    expect(r).toEqual([]);
  });
});
