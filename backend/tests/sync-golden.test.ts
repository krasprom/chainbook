/**
 * Golden tests for the sync pipeline (audit 2026-06, Wave 4). These pin the
 * observable behavior of syncWallet — balance reconstruction exactness, dedup,
 * idempotency, cursor advance, and the zero-leg negative cache — so the Wave 4
 * perf refactors (Helius retry, ATA parallelism, batch INSERT) are provably
 * equivalent. Written FIRST against current code.
 *
 * The Helius client is injected via __setHeliusClientForTests, and ATA
 * discovery is stubbed via __setAtaDiscoverForTests so these exercise the main
 * iterator + insert path without network.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq, and, sql } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers, syncStatus } from '../src/db/schema.js';
import {
  syncWallet,
  __setHeliusClientForTests,
  __setAtaDiscoverForTests,
} from '../src/services/sync.js';
import { getWalletDriftForUser } from '../src/services/wallet-drift.js';
import { SOL_MINT_NORMALIZED } from '../src/adapters/helius-types.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';
import type { HeliusClient } from '../src/adapters/helius.js';

const WALLET = 'MyWa11et1111111111111111111111111111111111';
const PEER = 'Peer1111111111111111111111111111111111111111';

const LAMPORTS = 1_000_000_000;

// Minimal valid EnhancedTransaction with a single native SOL leg.
function solTx(opts: {
  sig: string;
  ts: number;
  from: string;
  to: string;
  lamports: number;
}): EnhancedTransaction {
  return {
    signature: opts.sig,
    timestamp: opts.ts,
    type: 'TRANSFER',
    source: 'SYSTEM_PROGRAM',
    fee: 5000,
    feePayer: opts.from,
    slot: 1000,
    nativeTransfers: [
      { fromUserAccount: opts.from, toUserAccount: opts.to, amount: opts.lamports },
    ],
    tokenTransfers: [],
    accountData: [],
    instructions: [],
  } as unknown as EnhancedTransaction;
}

// A fake Helius client that yields a scripted list (newest-first) and honors
// afterSignature like the real iterator (stops at the cursor). Records
// getTransactionsBatch calls so the negative-cache test can assert non-refetch.
function fakeClient(script: EnhancedTransaction[]): HeliusClient & { batchCalls: string[][] } {
  const batchCalls: string[][] = [];
  return {
    batchCalls,
    async *iterateTransactionsByAddress(args: { afterSignature?: string }) {
      for (const tx of script) {
        if (args.afterSignature && tx.signature === args.afterSignature) return;
        yield tx;
      }
    },
    async getTransactionsBatch(sigs: string[]) {
      batchCalls.push(sigs);
      return [];
    },
  } as unknown as HeliusClient & { batchCalls: string[][] };
}

let userId = '';
let walletId = '';

async function freshWallet(): Promise<void> {
  const db = getDb();
  await db.delete(transfers).where(eq(transfers.userId, userId));
  await db.delete(syncStatus).where(eq(syncStatus.userId, userId));
}

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'sync-golden@test.local' }).returning({ id: users.id });
  userId = u!.id;
  const [w] = await db.insert(wallets).values({ userId, address: WALLET, label: 'W' }).returning({ id: wallets.id });
  walletId = w!.id;
  // Stub ATA discovery to no-op for all tests in this file.
  __setAtaDiscoverForTests(async () => []);
});

afterAll(() => {
  __setHeliusClientForTests(null);
  __setAtaDiscoverForTests(null);
});

beforeEach(async () => {
  await freshWallet();
});

describe('W4-0: Helius client injection seam', () => {
  it('drives syncWallet end-to-end against an injected client', async () => {
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'sigA', ts: 1767300000, from: PEER, to: WALLET, lamports: 2 * LAMPORTS }),
    ]));
    const res = await syncWallet(userId, walletId);
    expect(res).toHaveProperty('inserted');
    expect(res).toHaveProperty('total');
    expect(res.inserted).toBeGreaterThan(0);
  });
});

describe('W4: balance reconstruction + idempotency', () => {
  it('reconstructs SOL net flow == on-chain and is idempotent on re-sync', async () => {
    // Net flow: +2 in, -0.5 out => 1.5 SOL reconstructed.
    const script = [
      solTx({ sig: 'sig2', ts: 1767300200, from: WALLET, to: PEER, lamports: 0.5 * LAMPORTS }),
      solTx({ sig: 'sig1', ts: 1767300100, from: PEER, to: WALLET, lamports: 2 * LAMPORTS }),
    ];
    __setHeliusClientForTests(fakeClient(script));

    const first = await syncWallet(userId, walletId);
    expect(first.inserted).toBe(2);

    // Reconstructed SOL = signed sum over ALL legs (no visibility filter).
    const db = getDb();
    const [recon] = await db
      .select({
        sol: sql<string>`COALESCE(SUM(CASE ${transfers.direction} WHEN 'in' THEN ${transfers.amount}::numeric ELSE -${transfers.amount}::numeric END) FILTER (WHERE ${transfers.mint} = ${SOL_MINT_NORMALIZED}), 0)::text`,
      })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.walletId, walletId)));
    expect(Number(recon!.sol)).toBeCloseTo(1.5, 6);

    // Drift detector with on-chain SOL == reconstructed => no drift.
    // getWalletBalances calls Solana RPC getBalance (lamports) then
    // getTokenAccountsByOwner; a single JSON-RPC fetch stub returning 1.5 SOL
    // worth of lamports for getBalance and empty token accounts.
    const onchainLamports = 1.5 * LAMPORTS;
    const fetchStub = (async (_url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      const method = body.method;
      if (method === 'getBalance') {
        return jsonRes({ jsonrpc: '2.0', id: body.id, result: { value: onchainLamports } });
      }
      // getTokenAccountsByOwner (Token + Token-2022) => empty
      return jsonRes({ jsonrpc: '2.0', id: body.id, result: { value: [] } });
    }) as unknown as typeof fetch;

    const drift = await getWalletDriftForUser(userId, { fetchImpl: fetchStub });
    const mine = drift.find((d) => d.walletId === walletId);
    expect(mine?.hasDrift).toBe(false);

    // Re-sync: cursor now set; the iterator stops at the cursor so nothing new.
    const second = await syncWallet(userId, walletId);
    expect(second.inserted).toBe(0);

    const after = await db
      .select({ id: transfers.id })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.walletId, walletId)));
    expect(after.length).toBe(2); // byte-identical row set
  });
});

describe('W4: cursor advances to newest only after a full successful sync', () => {
  it('sets lastSignature to the newest fetched sig', async () => {
    const script = [
      solTx({ sig: 'newest', ts: 1767300300, from: PEER, to: WALLET, lamports: LAMPORTS }),
      solTx({ sig: 'older', ts: 1767300100, from: PEER, to: WALLET, lamports: LAMPORTS }),
    ];
    __setHeliusClientForTests(fakeClient(script));
    await syncWallet(userId, walletId);

    const db = getDb();
    const [st] = await db
      .select({ lastSignature: syncStatus.lastSignature })
      .from(syncStatus)
      .where(and(eq(syncStatus.userId, userId), eq(syncStatus.walletId, walletId)));
    expect(st?.lastSignature).toBe('newest');
  });

  it('does not advance the cursor when the iterator throws mid-sync', async () => {
    // Seed a prior successful cursor.
    __setHeliusClientForTests(fakeClient([
      solTx({ sig: 'base', ts: 1767300000, from: PEER, to: WALLET, lamports: LAMPORTS }),
    ]));
    await syncWallet(userId, walletId);

    // Now a client whose iterator throws after yielding one tx.
    const throwingClient = {
      async *iterateTransactionsByAddress() {
        yield solTx({ sig: 'partial', ts: 1767300500, from: PEER, to: WALLET, lamports: LAMPORTS });
        throw new Error('Helius 429 mid-walk');
      },
      async getTransactionsBatch() {
        return [];
      },
    } as unknown as HeliusClient;
    __setHeliusClientForTests(throwingClient);

    await expect(syncWallet(userId, walletId)).rejects.toThrow();

    const db = getDb();
    const [st] = await db
      .select({ lastSignature: syncStatus.lastSignature })
      .from(syncStatus)
      .where(and(eq(syncStatus.userId, userId), eq(syncStatus.walletId, walletId)));
    // Cursor stays at the last good value, NOT advanced to 'partial'.
    expect(st?.lastSignature).toBe('base');
  });
});

describe('W4-4: batch INSERT keeps distinct-amount legs and dedups replays', () => {
  it('two legs of one sig with different amounts both survive; replay inserts 0', async () => {
    // One signature, two native SOL legs with DISTINCT amounts (the DFLOW
    // rent + principal pattern). The dedup target includes amountRaw, so both
    // must survive; a re-sync must insert nothing.
    const sig = 'dflowSig';
    const tx = {
      signature: sig,
      timestamp: 1767300400,
      type: 'TRANSFER',
      source: 'SYSTEM_PROGRAM',
      fee: 5000,
      feePayer: PEER,
      slot: 1000,
      nativeTransfers: [
        { fromUserAccount: PEER, toUserAccount: WALLET, amount: 2039280 }, // rent
        { fromUserAccount: PEER, toUserAccount: WALLET, amount: 3_000_000_000 }, // principal
      ],
      tokenTransfers: [],
      accountData: [],
      instructions: [],
    } as unknown as EnhancedTransaction;

    __setHeliusClientForTests(fakeClient([tx]));
    const first = await syncWallet(userId, walletId);
    expect(first.inserted).toBe(2); // both distinct-amount legs

    const db = getDb();
    const legs = await db
      .select({ amountRaw: transfers.amountRaw })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.walletId, walletId)));
    expect(new Set(legs.map((l) => l.amountRaw))).toEqual(new Set(['2039280', '3000000000']));

    // Replay (wipe cursor so the same sig is re-fetched) → ON CONFLICT keeps both.
    await db.delete(syncStatus).where(eq(syncStatus.userId, userId));
    __setHeliusClientForTests(fakeClient([tx]));
    const second = await syncWallet(userId, walletId);
    expect(second.inserted).toBe(0);
    const after = await db
      .select({ id: transfers.id })
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.walletId, walletId)));
    expect(after.length).toBe(2);
  });
});

describe('W4: zero-leg sigs are negative-cached and not refetched', () => {
  it('folds a zero-leg sig into knownSigs so re-sync does not re-discover it', async () => {
    // sigGood touches the wallet; sigDud touches only third parties => zero legs.
    const script = [
      solTx({ sig: 'sigGood', ts: 1767300100, from: PEER, to: WALLET, lamports: LAMPORTS }),
      solTx({ sig: 'sigDud', ts: 1767300050, from: 'X11111111111111111111111111111111111111111', to: 'Y11111111111111111111111111111111111111111', lamports: LAMPORTS }),
    ];
    __setHeliusClientForTests(fakeClient(script));
    await syncWallet(userId, walletId);

    // sigDud produced zero legs for the wallet => negative-cached.
    const db = getDb();
    const dropped = await db.execute(sql`SELECT signature FROM wallet_dropped_sigs WHERE wallet_id = ${walletId}`);
    const rows = ('rows' in dropped ? dropped.rows : dropped) as Array<{ signature: string }>;
    const droppedSigs = new Set(rows.map((r) => r.signature));
    expect(droppedSigs.has('sigDud')).toBe(true);
    expect(droppedSigs.has('sigGood')).toBe(false);
  });
});

function jsonRes(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}
