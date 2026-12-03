import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, contacts, knownAddresses } from '../src/db/schema.js';
import { getCounterparties } from '../src/services/dashboard.js';
import { _resetIdentityCacheForTests } from '../src/services/identity.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CEX = '5tzFkiKscXHK5ZXCGbXbH4PJJjmpAj7yjt4hN8Hp7zqU';
const FRIEND = 'FrienD11111111111111111111111111111111111aa';
const RANDOM = 'RanDoM11111111111111111111111111111111111ab';

let userId = '';
let walletId = '';

async function seed() {
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'cp@example.com', passwordHash: 'x' }).returning();
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: 'MyWallet1', label: 'Main', color: 'slate' }).returning();
  walletId = w!.id;
}

async function tx(over: Partial<typeof transfers.$inferInsert>) {
  await getDb().insert(transfers).values({
    userId, walletId,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date('2026-04-15T10:00:00Z'),
    direction: 'in',
    fromAddress: 'X', toAddress: 'MyWallet1',
    mint: USDC, symbol: 'USDC',
    amount: '100', amountRaw: '100000000',
    decimals: 6, type: 'TRANSFER',
    priceUsd: '1.00',
    blockchain: 'solana', source: 'manual',
    ...over,
  });
}

beforeEach(async () => {
  _resetIdentityCacheForTests();
  await setupTestDb();
  await seed();
});

describe('getCounterparties', () => {
  it('aggregates inflow + outflow per counterparty, signed', async () => {
    await tx({ direction: 'in',  fromAddress: CEX,    toAddress: 'MyWallet1', amount: '300' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: CEX,    amount: '120' });
    await tx({ direction: 'in',  fromAddress: FRIEND, toAddress: 'MyWallet1', amount: '50' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties).toHaveLength(2);
    const cex = out.counterparties.find((c) => c.address === CEX)!;
    expect(cex.inflowUsd).toBeCloseTo(300);
    expect(cex.outflowUsd).toBeCloseTo(120);
    expect(cex.netUsd).toBeCloseTo(180);
    expect(cex.legCount).toBe(2);
    expect(cex.txCount).toBe(2);
  });

  it('sorts by gross volume (inflow + outflow), highest first', async () => {
    await tx({ direction: 'in',  fromAddress: CEX,    amount: '50' });
    await tx({ direction: 'in',  fromAddress: FRIEND, amount: '500' });
    await tx({ direction: 'in',  fromAddress: RANDOM, amount: '200' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([FRIEND, RANDOM, CEX]);
  });

  it('excludes own wallets from counterparty list', async () => {
    const db = getDb();
    const [w2] = await db.insert(wallets).values({
      userId, address: 'MyWallet2', label: 'Second', color: 'amber',
    }).returning();
    expect(w2!.id).toBeTruthy();
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: 'MyWallet2', amount: '100' });
    await tx({ direction: 'in',  fromAddress: CEX,         toAddress: 'MyWallet1', amount: '50' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    // MyWallet2 must not appear; only CEX.
    expect(out.counterparties.map((c) => c.address)).toEqual([CEX]);
  });

  it('attaches contact label when address is in user Address Book', async () => {
    const db = getDb();
    await db.insert(contacts).values({
      userId, address: FRIEND, label: 'My Buddy', isMe: false, isBlocked: false,
    });
    await tx({ direction: 'in', fromAddress: FRIEND, amount: '10' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    const friend = out.counterparties.find((c) => c.address === FRIEND)!;
    expect(friend.label).toBe('My Buddy');
    expect(friend.labelKind).toBe('contact');
  });

  it('falls back to Helius identity when no contact / known match', async () => {
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: CEX, amount: '10' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: {
        fetchBatch: async () => [
          { address: CEX, type: 'exchange', name: 'Coinbase 5', category: 'Centralized Exchange' },
        ],
        now: () => 0,
      },
    });
    const c = out.counterparties.find((x) => x.address === CEX)!;
    expect(c.label).toBe('Coinbase 5');
    expect(c.labelKind).toBe('identity');
  });

  it('respects dateFrom / dateTo window', async () => {
    await tx({ direction: 'in', fromAddress: CEX, amount: '10', blockTime: new Date('2026-01-15T00:00:00Z') });
    await tx({ direction: 'in', fromAddress: CEX, amount: '20', blockTime: new Date('2026-04-15T00:00:00Z') });
    const out = await getCounterparties(userId, {
      dateFrom: new Date('2026-04-01T00:00:00Z'),
      dateTo:   new Date('2026-04-30T00:00:00Z'),
    }, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    const c = out.counterparties.find((x) => x.address === CEX)!;
    expect(c.inflowUsd).toBeCloseTo(20);
  });

  it('skips legs without priceUsd for non-stable mints (cannot value)', async () => {
    // Non-stable mint — stables get an effective $1.00 even when DB
    // priceUsd is NULL, so this test exercises the "truly unpriced"
    // path with a custom test mint.
    const TOK = 'Tok11unpriced11111111111111111111111111111u';
    await tx({ direction: 'in', fromAddress: CEX, amount: '10', mint: TOK, priceUsd: '5' });
    await tx({ direction: 'in', fromAddress: CEX, amount: '50', mint: TOK, priceUsd: null });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    const c = out.counterparties.find((x) => x.address === CEX)!;
    expect(c.inflowUsd).toBeCloseTo(50); // 10 × 5
    expect(c.legCount).toBe(1);
  });

  it('values stablecoin legs at \$1.00 even when DB priceUsd is NULL', async () => {
    // Pre-pin sync rows had priceUsd=null for USDC/USDT — leaderboard
    // would silently drop them without the effective-price override.
    await tx({ direction: 'in', fromAddress: CEX, amount: '7385', mint: USDC, priceUsd: null });
    await tx({ direction: 'in', fromAddress: CEX, amount: '500',  mint: USDC, priceUsd: null });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    const c = out.counterparties.find((x) => x.address === CEX)!;
    expect(c.inflowUsd).toBeCloseTo(7885);
    expect(c.legCount).toBe(2);
  });

  it('honors limit', async () => {
    await tx({ direction: 'in', fromAddress: CEX,    amount: '1' });
    await tx({ direction: 'in', fromAddress: FRIEND, amount: '2' });
    await tx({ direction: 'in', fromAddress: RANDOM, amount: '3' });
    const out = await getCounterparties(userId, { limit: 2 }, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties).toHaveLength(2);
  });

  it('splits router-intermediate legs (SWAP, FLASH_*) into a separate routers list', async () => {
    const ROUTER = 'RouterPDA1111111111111111111111111111111111';
    // Real external counterparty — main leaderboard.
    await tx({ direction: 'in',  fromAddress: CEX, amount: '100', type: 'TRANSFER' });
    // Router PDA only seen via SWAP / FLASH_* legs — into routers list.
    await tx({ direction: 'in',  fromAddress: ROUTER, amount: '5000', type: 'SWAP' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: ROUTER, amount: '5000', type: 'SWAP' });
    await tx({ direction: 'in',  fromAddress: ROUTER, amount: '12000', type: 'FLASH_LOAN_END' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: ROUTER, amount: '12000', type: 'FLASH_LOAN_END' });
    await tx({ direction: 'in',  fromAddress: ROUTER, amount: '300', type: 'FLASH_BORROW_RESERVE_LIQUIDITY' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: ROUTER, amount: '300', type: 'FLASH_REPAY_RESERVE_LIQUIDITY' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([CEX]);
    expect(out.routers.map((c) => c.address)).toEqual([ROUTER]);
    const r = out.routers[0]!;
    expect(r.inflowUsd).toBeCloseTo(5000 + 12000 + 300);
    expect(r.outflowUsd).toBeCloseTo(5000 + 12000 + 300);
    expect(r.netUsd).toBeCloseTo(0);
    expect(r.legCount).toBe(6);
    // Totals reflect ONLY the external list, not routers — keeps the
    // leaderboard percentages honest.
    expect(out.totals.inflowUsd).toBeCloseTo(100);
    expect(out.totals.outflowUsd).toBeCloseTo(0);
  });

  it('returns empty routers list when no SWAP/FLASH legs exist', async () => {
    await tx({ direction: 'in', fromAddress: CEX, amount: '50' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.routers).toEqual([]);
  });

  it('reroutes known protocol PDAs from external to routers even on TRANSFER legs', async () => {
    // Raydium-Authority-style: address with a curated DEX label that
    // received a plain TRANSFER, not a SWAP. Must end up in the routers
    // list, not the main counterparties list.
    const RAYDIUM = 'RayAuthority1111111111111111111111111111111';
    await getDb().insert(knownAddresses).values({
      address: RAYDIUM, blockchain: 'solana', name: 'Raydium Authority', category: 'dex',
    });
    await tx({ direction: 'in', fromAddress: CEX, amount: '100', type: 'TRANSFER' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: RAYDIUM, amount: '500', type: 'TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([CEX]);
    const r = out.routers.find((c) => c.address === RAYDIUM)!;
    expect(r).toBeDefined();
    expect(r.label).toBe('Raydium Authority');
    expect(r.labelKind).toBe('known');
    expect(r.outflowUsd).toBeCloseTo(500);
  });

  it('merges router-by-type and router-by-label aggregates for the same address', async () => {
    // A protocol PDA that the user touched both via SWAP legs (router-by-
    // type) AND a direct TRANSFER (router-by-label) — totals must combine.
    const JUP = 'JupAggPDA111111111111111111111111111111111a';
    await getDb().insert(knownAddresses).values({
      address: JUP, blockchain: 'solana', name: 'Jupiter PDA', category: 'dex',
    });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: JUP, amount: '200', type: 'SWAP' });
    await tx({ direction: 'in',  fromAddress: JUP, amount: '180', type: 'SWAP' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: JUP, amount: '50',  type: 'TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([]);
    const r = out.routers.find((c) => c.address === JUP)!;
    expect(r).toBeDefined();
    expect(r.inflowUsd).toBeCloseTo(180);
    expect(r.outflowUsd).toBeCloseTo(250);
    expect(r.legCount).toBe(3);
  });

  it('does NOT reroute Helius identity type=exchange (CEX hot wallets stay in main)', async () => {
    await tx({ direction: 'in', fromAddress: CEX, amount: '500', type: 'TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: {
        fetchBatch: async () => [
          { address: CEX, type: 'exchange', name: 'Coinbase', category: 'Centralized Exchange' },
        ],
        now: () => 0,
      },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([CEX]);
    expect(out.routers).toEqual([]);
  });

  it('contact label is kept as the displayed name but does NOT pin to main', async () => {
    // Users routinely label router/vault addresses for readability ("My
    // Marginfi flash-loan vault"). The label should be preserved, but the
    // row still belongs in the routers card — not main.
    const VAULT = 'ContactedPDA111111111111111111111111111111z';
    await getDb().insert(knownAddresses).values({
      address: VAULT, blockchain: 'solana', name: 'Some DEX', category: 'dex',
    });
    await getDb().insert(contacts).values({
      userId, address: VAULT, label: 'My pet name for it', isMe: false, isBlocked: false,
    });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: VAULT, amount: '300', type: 'TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([]);
    const r = out.routers.find((c) => c.address === VAULT)!;
    expect(r.label).toBe('My pet name for it');
    expect(r.labelKind).toBe('contact');
  });

  it('pin-to-routers: address with ANY router-type leg moves all its other legs too', async () => {
    // BAci-style: bot/vault wallet that has FLASH_LOAN_END legs AND some
    // residual CLOSE_ACCOUNT / UNKNOWN legs. Without pinning, the residual
    // legs leak back into main with a contact label.
    const BOT = 'BotVault1111111111111111111111111111111111c';
    await getDb().insert(contacts).values({
      userId, address: BOT, label: 'Marginfi flash-loan vault', isMe: false, isBlocked: false,
    });
    await tx({ direction: 'in',  fromAddress: BOT, amount: '1000', type: 'FLASH_LOAN_END' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: BOT, amount: '1000', type: 'FLASH_LOAN_END' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: BOT, amount: '5',    type: 'CLOSE_ACCOUNT' });
    await tx({ direction: 'in',  fromAddress: BOT, amount: '2', type: 'TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([]);
    const r = out.routers.find((c) => c.address === BOT)!;
    // All 4 legs counted (2 flash + 1 close + 1 transfer).
    expect(r.legCount).toBe(4);
    expect(r.label).toBe('Marginfi flash-loan vault');
  });

  it('allowlist: WITHDRAW / DEPOSIT / STAKE_* / NFT_LISTING etc. are routers', async () => {
    // DdZR-style: yield-vault wallet seen via WITHDRAW + an SPL CLOSE_ACCOUNT
    // and otherwise unlabeled. Should land in routers via the inverted
    // type allowlist alone.
    const VAULT = 'YieldVault11111111111111111111111111111111y';
    await tx({ direction: 'in', fromAddress: VAULT, amount: '120', type: 'WITHDRAW' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: VAULT, amount: '5', type: 'CLOSE_ACCOUNT' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([]);
    expect(out.routers.map((c) => c.address)).toEqual([VAULT]);
  });

  it('UNKNOWN tx type stays in main when address has no other router signal', async () => {
    // We don't reclassify UNKNOWN — Helius lacks signal, so we keep the
    // user's view. They can still mark it as a contact for a friendly name.
    const PEER = 'UnknownPeer1111111111111111111111111111111d';
    await tx({ direction: 'in', fromAddress: PEER, amount: '20', type: 'UNKNOWN' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address)).toEqual([PEER]);
    expect(out.routers).toEqual([]);
  });

  it('SOL_TRANSFER and SPL_TRANSFER types stay in main as p2p primitives', async () => {
    // Helius normalizes plain wallet-to-wallet sends as SOL_TRANSFER /
    // SPL_TRANSFER (vs TRANSFER/TRANSFER_CHECKED on token program calls).
    // All four are p2p, not router-y.
    const SOL_PEER = 'SolPeer1111111111111111111111111111111111111';
    const SPL_PEER = 'SplPeer2222222222222222222222222222222222222';
    await tx({ direction: 'in', fromAddress: SOL_PEER, amount: '5', type: 'SOL_TRANSFER' });
    await tx({ direction: 'out', fromAddress: 'MyWallet1', toAddress: SPL_PEER, amount: '50', type: 'SPL_TRANSFER' });
    const out = await getCounterparties(userId, {}, {
      identityOpts: { fetchBatch: async () => [], now: () => 0 },
    });
    expect(out.counterparties.map((c) => c.address).sort()).toEqual([SOL_PEER, SPL_PEER].sort());
    expect(out.routers).toEqual([]);
  });
});
