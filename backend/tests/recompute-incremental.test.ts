/**
 * W4-6 equivalence tests. Written FIRST, against the CURRENT full-recompute
 * code — they pin the cross-wallet retroactive invariants the existing
 * single-wallet suites (recompute-spam.test.ts, blocklist.test.ts) miss, so the
 * incremental/skip refactor is provably non-lossy.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, rules as rulesTable } from '../src/db/schema.js';
import { recomputeSpamForUser } from '../src/services/sync.js';
import { recomputeBlockedForUser, blockAddress, unblockAddress } from '../src/services/blocklist.js';
import { contacts } from '../src/db/schema.js';

const SOL = 'So11111111111111111111111111111111111111111';
// X = the address paid OUT from wallet A. The dust sender shares X's 5-char
// prefix AND 4-char suffix → exact-both lookalike once X is trusted.
const X = 'PAYEExxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxYZ12';
const LOOKALIKE = 'PAYEEzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzYZ12';
const SPL = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const NOPRICE = { get: () => null };

let userId = '';
let walletA = '';
let walletB = '';

async function ins(o: {
  wallet: string; sig: string; dir: 'in' | 'out'; mint?: string; symbol?: string;
  amount: string; amountRaw: string; from: string; to: string; price?: string | null; spam?: boolean;
}): Promise<string> {
  const db = getDb();
  const [r] = await db.insert(transfers).values({
    userId, walletId: o.wallet, signature: o.sig, blockTime: new Date('2025-01-01T00:00:00Z'),
    direction: o.dir, fromAddress: o.from, toAddress: o.to, mint: o.mint ?? SOL, symbol: o.symbol ?? null,
    amount: o.amount, amountRaw: o.amountRaw, decimals: 9, type: 'TRANSFER',
    priceUsd: o.price ?? null, isSpam: o.spam ?? false, isBlocked: false, visible: true, isRentOverhead: false,
  }).returning({ id: transfers.id });
  return r!.id;
}
async function spamOf(id: string): Promise<boolean> {
  const db = getDb();
  const [r] = await db.select({ s: transfers.isSpam }).from(transfers).where(eq(transfers.id, id));
  return r!.s;
}
async function blockedOf(id: string): Promise<boolean> {
  const db = getDb();
  const [r] = await db.select({ b: transfers.isBlocked }).from(transfers).where(eq(transfers.id, id));
  return r!.b;
}

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'w46@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [a] = await db.insert(wallets).values({ userId, address: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', label: 'A', internal: true }).returning({ id: wallets.id });
  const [b] = await db.insert(wallets).values({ userId, address: 'WalletBBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', label: 'B', internal: true }).returning({ id: wallets.id });
  walletA = a!.id; walletB = b!.id;
});

describe('W4-6 invariant: cross-wallet retroactive spam dust', () => {
  it('an OUT payment to X in wallet A retroactively flags a lookalike dust IN on wallet B', async () => {
    // Old SPL dust on wallet B from a lookalike of X (tiny unpriced amount →
    // rides the priced-dust lookalike branch, not the SOL lamport-poison rule).
    const dust = await ins({
      wallet: walletB, sig: 'dustB', dir: 'in', mint: SPL, symbol: 'SCAM',
      amount: '0.0000001', amountRaw: '100', from: LOOKALIKE, to: 'WalletBBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    // X not yet trusted → dust is clean.
    await recomputeSpamForUser(userId, NOPRICE);
    expect(await spamOf(dust)).toBe(false);

    // Pay X from wallet A → X joins the global trusted set.
    await ins({ wallet: walletA, sig: 'payX', dir: 'out', amount: '1', amountRaw: '1000000000',
      from: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', to: X });
    await recomputeSpamForUser(userId, NOPRICE);

    // The wallet-B dust now lookalikes a trusted address → flagged spam.
    expect(await spamOf(dust)).toBe(true);
  });
});

describe('W4-6 invariant: cross-wallet blocked flag', () => {
  it('blocking Z flags matching rows on BOTH wallets', async () => {
    const Z = 'BadActorZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
    const inA = await ins({ wallet: walletA, sig: 'inZ', dir: 'in', amount: '1', amountRaw: '1000000000',
      from: Z, to: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const outB = await ins({ wallet: walletB, sig: 'outZ', dir: 'out', amount: '1', amountRaw: '1000000000',
      from: 'WalletBBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', to: Z });

    await blockAddress(userId, Z);
    expect(await blockedOf(inA)).toBe(true);
    expect(await blockedOf(outB)).toBe(true);

    // Unblock clears both.
    await unblockAddress(userId, Z);
    expect(await blockedOf(inA)).toBe(false);
    expect(await blockedOf(outB)).toBe(false);
  });
});

describe('W4-6: spam recompute is an identity on an unchanged trusted set', () => {
  it('a second recompute with no input change leaves every flag byte-identical', async () => {
    const dust = await ins({ wallet: walletB, sig: 'd', dir: 'in', mint: SPL, symbol: 'SCAM',
      amount: '0.0000001', amountRaw: '100', from: LOOKALIKE, to: 'WalletBBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    await ins({ wallet: walletA, sig: 'payX', dir: 'out', amount: '1', amountRaw: '1000000000',
      from: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', to: X });
    await recomputeSpamForUser(userId, NOPRICE);
    const first = await spamOf(dust);
    await recomputeSpamForUser(userId, NOPRICE);
    expect(await spamOf(dust)).toBe(first);
  });
});

describe('W4-6: mint-blocklist change flips rows even with an unchanged trusted set', () => {
  it('adding a mark_spam_mint rule flags held rows (both directions)', async () => {
    const heldIn = await ins({ wallet: walletA, sig: 'hin', dir: 'in', mint: SPL, symbol: 'JUNK',
      amount: '5', amountRaw: '5', from: 'SomeoneXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX', to: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const heldOut = await ins({ wallet: walletA, sig: 'hout', dir: 'out', mint: SPL, symbol: 'JUNK',
      amount: '5', amountRaw: '5', from: 'WalletAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', to: 'SomeoneXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' });
    await recomputeSpamForUser(userId, NOPRICE);
    expect(await spamOf(heldIn)).toBe(false);

    const db = getDb();
    await db.insert(rulesTable).values({ userId, ruleType: 'mark_spam_mint', enabled: true, config: { mints: [SPL], symbols: [] } });
    await recomputeSpamForUser(userId, NOPRICE);
    expect(await spamOf(heldIn)).toBe(true);
    expect(await spamOf(heldOut)).toBe(true);
    void and; void contacts;
  });
});
