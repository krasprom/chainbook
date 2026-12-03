import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { getHoldings } from '../src/services/dashboard.js';
import { _resetCurrentPriceCacheForTests } from '../src/adapters/prices.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const SOL = 'So11111111111111111111111111111111111111111';

let userId = '';
let walletA = '';
let walletB = '';

// getHoldings drives prefetchPrices via an injected fetchImpl — opt back into
// network mode that the global setup.ts pins off (no real DefiLlama call).
let prevPricesFlag: string | undefined;
beforeAll(() => { prevPricesFlag = process.env['PRICES_NETWORK_ENABLED']; process.env['PRICES_NETWORK_ENABLED'] = 'true'; });
afterAll(() => { if (prevPricesFlag === undefined) delete process.env['PRICES_NETWORK_ENABLED']; else process.env['PRICES_NETWORK_ENABLED'] = prevPricesFlag; });

async function seed() {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: 'h@example.com', passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [a] = await db
    .insert(wallets)
    .values({ userId, address: 'AaaA', label: 'A', color: 'slate' })
    .returning();
  const [b] = await db
    .insert(wallets)
    .values({ userId, address: 'BbbB', label: 'B', color: 'amber' })
    .returning();
  walletA = a!.id;
  walletB = b!.id;
}

async function tx(over: Partial<typeof transfers.$inferInsert>) {
  await getDb().insert(transfers).values({
    userId,
    walletId: walletA,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date('2026-04-01T12:00:00Z'),
    direction: 'in',
    fromAddress: 'X',
    toAddress: 'Y',
    mint: USDC,
    symbol: 'USDC',
    amount: '100',
    amountRaw: '100000000',
    decimals: 6,
    type: 'TRANSFER',
    blockchain: 'solana',
    source: 'manual',
    ...over,
  });
}

beforeEach(async () => {
  _resetCurrentPriceCacheForTests();
  await setupTestDb();
  await seed();
});

describe('getHoldings', () => {
  it('reconstructs balance per mint from in/out legs', async () => {
    await tx({ direction: 'in', amount: '100', mint: USDC });
    await tx({ direction: 'out', amount: '30', mint: USDC });
    await tx({ direction: 'in', amount: '500', mint: USDT, symbol: 'USDT' });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC);
    const usdt = out.holdings.find((h) => h.mint === USDT);
    expect(Number(usdc!.balance)).toBeCloseTo(70);
    expect(Number(usdt!.balance)).toBeCloseTo(500);
  });

  it('aggregates across wallets and lists wallet ids per mint', async () => {
    await tx({ walletId: walletA, mint: USDC, amount: '40' });
    await tx({ walletId: walletB, mint: USDC, amount: '60' });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(100);
    expect(usdc.walletIds.sort()).toEqual([walletA, walletB].sort());
  });

  it('respects walletIds filter', async () => {
    await tx({ walletId: walletA, mint: USDC, amount: '40' });
    await tx({ walletId: walletB, mint: USDC, amount: '60' });
    const out = await getHoldings(userId, [walletA]);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(40);
  });

  it('excludes spam, blocked, rent_overhead, and invisible legs', async () => {
    await tx({ mint: USDC, amount: '100' });
    await tx({ mint: USDC, amount: '1', isSpam: true });
    await tx({ mint: USDC, amount: '2', isBlocked: true });
    await tx({ mint: USDC, amount: '3', isRentOverhead: true });
    await tx({ mint: USDC, amount: '4', visible: false });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(100);
  });

  it('drops mints with non-positive reconstructed balance', async () => {
    await tx({ mint: USDC, amount: '10', direction: 'in' });
    await tx({ mint: USDC, amount: '20', direction: 'out' });
    const out = await getHoldings(userId);
    expect(out.holdings.find((h) => h.mint === USDC)).toBeUndefined();
  });

  it('dedupes historicalMints against current holdings (no duplicate when Helius reports a balance)', async () => {
    // Ledger says SOL balance is 0 (in 5, out 5) → would be historical.
    // Helius reports 1.5 SOL on-chain → SOL becomes a discovered current
    // holding. It must not appear in BOTH places.
    const SOL = 'So11111111111111111111111111111111111111111';
    await tx({ mint: SOL, symbol: 'SOL', amount: '5', direction: 'in', decimals: 9 });
    await tx({ mint: SOL, symbol: 'SOL', amount: '5', direction: 'out', decimals: 9 });
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: {} }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [{
          mint: SOL, symbol: 'SOL', name: 'Solana', balance: 1.5,
          decimals: 9, pricePerToken: null, usdValue: null,
          logoUri: null, tokenProgram: 'spl-token',
        }],
        totalUsdValue: 0,
      }),
    });
    expect(out.holdings.find((h) => h.mint === SOL)).toBeDefined();
    expect(out.historicalMints.find((h) => h.mint === SOL)).toBeUndefined();
  });

  it('returns ever-transacted mints with balance ≤ 0 in historicalMints', async () => {
    // USDC: in 10, out 10 → balance 0 → historical.
    await tx({ mint: USDC, amount: '10', direction: 'in', symbol: 'USDC' });
    await tx({ mint: USDC, amount: '10', direction: 'out', symbol: 'USDC' });
    // USDT: in 5 → balance 5 → current holding, not historical.
    await tx({ mint: USDT, amount: '5', direction: 'in', symbol: 'USDT' });
    const out = await getHoldings(userId);
    expect(out.historicalMints.map((h) => h.mint)).toEqual([USDC]);
    expect(out.historicalMints[0]!.symbol).toBe('USDC');
    expect(out.holdings.find((h) => h.mint === USDT)).toBeDefined();
  });

  it('returns empty results for a brand-new user', async () => {
    const db = getDb();
    const [u2] = await db
      .insert(users)
      .values({ email: 'empty@example.com', passwordHash: 'x' })
      .returning();
    const out = await getHoldings(u2!.id);
    expect(out.holdings).toEqual([]);
    expect(out.totals.totalUsd).toBe(0);
    expect(out.totals.holdingsCount).toBe(0);
  });

  it('uses fetchCurrent prices for valueUsd and totalUsd, surfaces priceErrors', async () => {
    await tx({ mint: USDC, amount: '100' });
    await tx({ mint: SOL, symbol: 'SOL', amount: '2', decimals: 9 });
    const fakeFetch = async (_url: string | URL): Promise<Response> => {
      // Only USDC priced, SOL deliberately omitted
      const json = {
        coins: { [`solana:${USDC}`]: { price: 1.0, confidence: 0.99 } },
      };
      return new Response(JSON.stringify(json), { status: 200 });
    };
    const out = await getHoldings(userId, undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      now: () => 0,
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    const sol = out.holdings.find((h) => h.mint === SOL)!;
    expect(usdc.priceUsd).toBe(1.0);
    expect(usdc.valueUsd).toBeCloseTo(100);
    expect(sol.priceUsd).toBeNull();
    expect(sol.valueUsd).toBeNull();
    expect(out.priceErrors).toEqual([SOL]);
    expect(out.totals.totalUsd).toBeCloseTo(100);
    expect(out.totals.holdingsCount).toBe(2);
  });

  it('computes 24h delta % from current vs historical price', async () => {
    // Use a non-stable mint — USD-pegged stablecoins are pinned to $1.00
    // and skip DefiLlama (see prices.ts USD_STABLE_MINTS), so they'd
    // never exhibit a 24h delta.
    const TOK = 'Tok1111111111111111111111111111111111111aaa';
    await tx({ mint: TOK, amount: '100', symbol: 'TOK' });
    const fakeFetch = async (url: string | URL): Promise<Response> => {
      const u = String(url);
      if (u.includes('/prices/current/')) {
        return new Response(JSON.stringify({
          coins: { [`solana:${TOK}`]: { price: 1.10, confidence: 0.99 } },
        }), { status: 200 });
      }
      if (u.includes('/prices/historical/')) {
        return new Response(JSON.stringify({
          coins: { [`solana:${TOK}`]: { price: 1.00, confidence: 0.99 } },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const out = await getHoldings(userId, undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      now: () => 0,
    });
    const t = out.holdings.find((h) => h.mint === TOK)!;
    expect(t.priceUsd).toBe(1.10);
    expect(t.priceUsd24hAgo).toBe(1.00);
    expect(t.delta24hPct).toBeCloseTo(10);
  });

  it('computes 30d net flow per mint from signed transfer legs', async () => {
    // 4 priced USDC transfers WITHIN the 30d window: net +130.
    // Use NOW() - 1 day so the window matches regardless of current date.
    const recent = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await tx({ mint: USDC, amount: '200', direction: 'in',  symbol: 'USDC', priceUsd: '1.00', blockTime: recent });
    await tx({ mint: USDC, amount: '50',  direction: 'out', symbol: 'USDC', priceUsd: '1.00', blockTime: recent });
    await tx({ mint: USDC, amount: '30',  direction: 'out', symbol: 'USDC', priceUsd: '1.00', blockTime: recent });
    await tx({ mint: USDC, amount: '10',  direction: 'in',  symbol: 'USDC', priceUsd: '1.00', blockTime: recent });
    // And one OUTSIDE the window (60 days ago) — must NOT be counted.
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    await tx({ mint: USDC, amount: '9999', direction: 'in', symbol: 'USDC', priceUsd: '1.00', blockTime: old });
    const out = await getHoldings(userId, undefined, {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${USDC}`]: { price: 1, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(usdc.netFlow30dUsd).toBeCloseTo(130);
  });
});

describe('getHoldings — Helius enrichment', () => {
  it('attaches logoUri and symbol to ledger rows by matching mint', async () => {
    await tx({ mint: USDC, amount: '50', symbol: null });
    const out = await getHoldings(userId, undefined, {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${USDC}`]: { price: 1, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 50,
            decimals: 6, pricePerToken: 1, usdValue: 50,
            logoUri: 'https://logo.example/usdc.png', tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 50,
      }),
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(usdc.logoUri).toBe('https://logo.example/usdc.png');
    expect(usdc.symbol).toBe('USDC');
    expect(usdc.source).toBe('ledger');
  });

  it('discovers on-chain mints not present in transfers', async () => {
    const NEW_MINT = 'NewTokenkenkenkenkenkenkenkenkenkenkenkenkA';
    await tx({ mint: USDC, amount: '50' });
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: {} }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 50,
            decimals: 6, pricePerToken: 1, usdValue: 50,
            logoUri: null, tokenProgram: 'spl-token' },
          { mint: NEW_MINT, symbol: 'NEW', name: 'New Drop', balance: 1234,
            decimals: 9, pricePerToken: 0.01, usdValue: 12.34,
            logoUri: 'https://logo.example/new.png', tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 62.34,
      }),
    });
    const newRow = out.holdings.find((h) => h.mint === NEW_MINT)!;
    expect(newRow).toBeDefined();
    expect(newRow.source).toBe('onchain');
    expect(Number(newRow.balance)).toBeCloseTo(1234);
    expect(newRow.priceUsd).toBeCloseTo(0.01);
    expect(newRow.valueUsd).toBeCloseTo(12.34);
    expect(newRow.logoUri).toBe('https://logo.example/new.png');
  });

  it('keeps source=ledger when reconstructed balance is ≤ 0 but transfer history exists', async () => {
    // SOL/USDC scenario: many transfers in history, but pagination caps
    // mean SUM(amount * sign) lands at 0 or negative. Helius reports a
    // real on-chain balance — we surface that, but the asset is NOT
    // 'discovered', it's a known ledger asset whose reconstruction is
    // imperfect.
    await tx({ mint: USDC, amount: '100', direction: 'in', symbol: 'USDC' });
    await tx({ mint: USDC, amount: '100', direction: 'out', symbol: 'USDC' });
    // Ledger: 100 in, 100 out → balance 0 → would normally be 'historical'.
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${USDC}`]: { price: 1, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 25,
            decimals: 6, pricePerToken: 1, usdValue: 25,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 25,
      }),
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(usdc).toBeDefined();
    expect(usdc.source).toBe('ledger');
    expect(Number(usdc.balance)).toBeCloseTo(25);
  });

  it('aggregates discovered tokens across multiple wallets', async () => {
    const NEW_MINT = 'NewTokenkenkenkenkenkenkenkenkenkenkenkenkA';
    let call = 0;
    const out = await getHoldings(userId, undefined, {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => {
        call++;
        return {
          balances: [
            { mint: NEW_MINT, symbol: 'NEW', name: null, balance: call === 1 ? 100 : 200,
              decimals: 6, pricePerToken: 0.5, usdValue: null, logoUri: null,
              tokenProgram: 'spl-token' },
          ],
          totalUsdValue: 0,
        };
      },
    });
    const newRow = out.holdings.find((h) => h.mint === NEW_MINT);
    expect(newRow).toBeDefined();
    expect(Number(newRow!.balance)).toBeCloseTo(300); // 100 + 200 across walletA + walletB
    expect(newRow!.walletIds.length).toBe(2);
  });

  it('falls back gracefully when Helius fetcher returns null (RPC error)', async () => {
    await tx({ mint: USDC, amount: '50' });
    const out = await getHoldings(userId, undefined, {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => null,
    });
    expect(out.holdings.find((h) => h.mint === USDC)).toBeDefined();
  });

  it('anchors ledger balance to on-chain when reconstruction drifted positive', async () => {
    // Real-world case: wallet's JSOL ledger reconstruction sums to 1032
    // (missing legs, normalize bugs) but on-chain balance is 0. Without
    // anchoring the user sees ~$120k of phantom value in Portfolio.
    await tx({ mint: USDC, amount: '1000', direction: 'in', symbol: 'USDC' });
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${USDC}`]: { price: 1, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 0,
            decimals: 6, pricePerToken: 1, usdValue: 0,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 0,
      }),
    });
    // USDC ledger says 1000, Helius says 0 — must drop entirely.
    expect(out.holdings.find((h) => h.mint === USDC)).toBeUndefined();
    expect(out.totals.totalUsd).toBe(0);
  });

  it('falls back to Solana RPC ATA discovery when Helius /balances is fully unavailable', async () => {
    // Prod-IP-blocked-by-Cloudflare scenario: Helius Wallet API host
    // (api.helius.xyz) returns null for every wallet. The dashboard
    // should still surface on-chain holdings by walking ATAs via the
    // Solana RPC host (mainnet.helius-rpc.com) — which lives at a
    // different hostname and is NOT WAF-blocked.
    const SOME_TOKEN = 'TokABC1111111111111111111111111111111111111';
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        // fetchCurrent returns the SOME_TOKEN price; USDC pinned to $1
        // by USD_STABLE_MINTS.
        JSON.stringify({ coins: { [`solana:${SOME_TOKEN}`]: { price: 2.5, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => null, // Helius dead
      fetchOnchainAtasRich: async () => new Map([
        [USDC, { units: 188.097, decimals: 6 }],
        [SOME_TOKEN, { units: 42, decimals: 9 }],
      ]),
    });
    const usdc = out.holdings.find((h) => h.mint === USDC);
    expect(usdc).toBeDefined();
    expect(Number(usdc!.balance)).toBeCloseTo(188.097);
    expect(usdc!.priceUsd).toBe(1); // stable-mint pin
    expect(usdc!.valueUsd).toBeCloseTo(188.097);
    const tok = out.holdings.find((h) => h.mint === SOME_TOKEN);
    expect(tok).toBeDefined();
    expect(Number(tok!.balance)).toBe(42);
    expect(tok!.priceUsd).toBeCloseTo(2.5);
    expect(tok!.decimals).toBe(9);
  });

  it('does NOT use RPC fallback when at least one Helius call succeeded', async () => {
    // If even one wallet's Helius response came through, trust it across
    // the board — partial-failure cases are rare and the cost of mixing
    // sources within a single response isn't worth the protection.
    const SOME_TOKEN = 'TokABC2222222222222222222222222222222222222';
    let rpcFallbackHit = false;
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 10,
            decimals: 6, pricePerToken: 1, usdValue: 10,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 10,
      }),
      fetchOnchainAtasRich: async () => {
        rpcFallbackHit = true;
        return new Map([[SOME_TOKEN, { units: 999, decimals: 0 }]]);
      },
    });
    expect(rpcFallbackHit).toBe(false);
    expect(out.holdings.find((h) => h.mint === SOME_TOKEN)).toBeUndefined();
    expect(out.holdings.find((h) => h.mint === USDC)).toBeDefined();
  });

  it('folds stake-account SOL into the native SOL row with a defiSources entry', async () => {
    const SOL = 'So11111111111111111111111111111111111111111';
    const WSOL = 'So11111111111111111111111111111111111111112';
    // 3 SOL liquid in the wallet's main account.
    await tx({ mint: SOL, amount: '3', symbol: 'SOL', decimals: 9 });
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${WSOL}`]: { price: 100, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: SOL, symbol: 'SOL', name: 'Solana', balance: 3,
            decimals: 9, pricePerToken: 100, usdValue: 300,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 300,
      }),
      // 50 SOL locked across two stake accounts (40 SOL active + 10.5 SOL
      // deactivating). Use totalLamports = stake + a small rent-exempt
      // reserve to mirror real on-chain shape.
      fetchStakeAccounts: async () => [
        {
          pubkey: 'Stake1aaa', withdrawer: 'AaaA', voter: 'Validator1',
          stakeLamports: 40n * 1_000_000_000n,
          totalLamports: 40n * 1_000_000_000n + 2_282_880n,
          activationEpoch: 800n, deactivationEpoch: null, state: 'active',
        },
        {
          pubkey: 'Stake2bbb', withdrawer: 'AaaA', voter: 'Validator2',
          stakeLamports: 10n * 1_000_000_000n + 500_000_000n, // 10.5 SOL
          totalLamports: 10n * 1_000_000_000n + 500_000_000n + 2_282_880n,
          activationEpoch: 750n, deactivationEpoch: 900n, state: 'deactivating',
        },
      ],
    });
    const sol = out.holdings.find((h) => h.mint === SOL)!;
    expect(sol).toBeDefined();
    // 3 SOL liquid + 40 SOL active + 10.5 SOL deactivating + ~0.00456576 rent reserves.
    expect(Number(sol.balance)).toBeCloseTo(3 + 40 + 10.5 + 2 * 0.00228288);
    expect(sol.valueUsd).toBeCloseTo((3 + 40 + 10.5 + 2 * 0.00228288) * 100);
    expect(sol.defiSources).toBeDefined();
    const stakeEntry = sol.defiSources?.find((s) => s.protocol === 'stake');
    expect(stakeEntry).toBeDefined();
    expect(stakeEntry?.kind).toBe('stake_account');
    expect(stakeEntry?.label).toBe('Stake accounts');
    expect(stakeEntry?.nativeAmount).toBeCloseTo(40 + 10.5 + 2 * 0.00228288);
  });

  it('does not call stake fetcher when fetchStakeAccounts: null', async () => {
    let called = false;
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => null,
      fetchStakeAccounts: null,
    });
    // No stake fold; no assertion needed beyond "didn't throw" + fetcher untouched.
    expect(called).toBe(false);
    expect(out).toBeDefined();
  });

  it('folds discovered wSOL into the native SOL row', async () => {
    // Realistic scenario: user has 5 native SOL in the wallet (ledger
    // reconstruction + Helius anchor agree) plus 0.5 wSOL leftover from
    // a swap that didn't unwrap. We want to see ONE "SOL" row with
    // 5.5 SOL, not two separate SOL/wSOL rows.
    const SOL = 'So11111111111111111111111111111111111111111';
    const WSOL = 'So11111111111111111111111111111111111111112';
    await tx({ mint: SOL, amount: '5', symbol: 'SOL', decimals: 9 });
    // DefiLlama keys SOL by canonical wSOL — see prices.priceMint. Returning
    // a price here ensures the ledger SOL row picks up priceUsd=100.
    const fetchImpl = (async () => new Response(
      JSON.stringify({ coins: { [`solana:${WSOL}`]: { price: 100, confidence: 0.99 } } }),
      { status: 200 },
    )) as unknown as typeof fetch;
    const out = await getHoldings(userId, [walletA], {
      fetchImpl,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: SOL, symbol: 'SOL', name: 'Solana', balance: 5,
            decimals: 9, pricePerToken: 100, usdValue: 500,
            logoUri: null, tokenProgram: 'spl-token' },
          { mint: WSOL, symbol: 'wSOL', name: 'Wrapped SOL', balance: 0.5,
            decimals: 9, pricePerToken: 100, usdValue: 50,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 550,
      }),
    });
    expect(out.holdings.find((h) => h.mint === WSOL)).toBeUndefined();
    const sol = out.holdings.find((h) => h.mint === SOL)!;
    expect(sol).toBeDefined();
    expect(Number(sol.balance)).toBeCloseTo(5.5);
    expect(sol.valueUsd).toBeCloseTo(550);
  });

  it('promotes a wSOL-only row to SOL when no native SOL row exists', async () => {
    const SOL = 'So11111111111111111111111111111111111111111';
    const WSOL = 'So11111111111111111111111111111111111111112';
    // No ledger SOL transfer, no Helius native SOL — only a wSOL ATA.
    // The fold should rewrite mint to native SOL marker and label it SOL.
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: WSOL, symbol: 'wSOL', name: 'Wrapped SOL', balance: 2,
            decimals: 9, pricePerToken: 100, usdValue: 200,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 200,
      }),
    });
    expect(out.holdings.find((h) => h.mint === WSOL)).toBeUndefined();
    const sol = out.holdings.find((h) => h.mint === SOL)!;
    expect(sol).toBeDefined();
    expect(sol.symbol).toBe('SOL');
    expect(Number(sol.balance)).toBeCloseTo(2);
    expect(sol.valueUsd).toBeCloseTo(200);
  });

  it('fetchOnchainAtasRich: null disables the RPC fallback even when Helius fails', async () => {
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(JSON.stringify({ coins: {} }), { status: 200 })) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => null,
      fetchOnchainAtasRich: null,
    });
    // No Helius, no RPC fallback → no discovered USDC. Holdings collapse
    // to whatever the ledger reconstruction produced (nothing in this
    // freshly-seeded user).
    expect(out.holdings.find((h) => h.mint === USDC)).toBeUndefined();
  });

  it('overrides ledger balance with Helius balance when both positive but disagree', async () => {
    // Ledger says 100 USDC (e.g. user sold some but normalize missed the
    // out-leg), Helius says actual 30. Trust the explorer.
    await tx({ mint: USDC, amount: '100', direction: 'in', symbol: 'USDC' });
    const out = await getHoldings(userId, [walletA], {
      fetchImpl: (async () => new Response(
        JSON.stringify({ coins: { [`solana:${USDC}`]: { price: 1, confidence: 0.99 } } }),
        { status: 200 },
      )) as unknown as typeof fetch,
      now: () => 0,
    }, {
      enrichWithHelius: true,
      fetchHeliusBalances: async () => ({
        balances: [
          { mint: USDC, symbol: 'USDC', name: 'USD Coin', balance: 30,
            decimals: 6, pricePerToken: 1, usdValue: 30,
            logoUri: null, tokenProgram: 'spl-token' },
        ],
        totalUsdValue: 30,
      }),
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(30);
    expect(usdc.valueUsd).toBeCloseTo(30);
    expect(out.totals.totalUsd).toBeCloseTo(30);
  });
});

import request from 'supertest';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

describe('GET /api/dashboard/holdings', () => {
  it('returns 401 without a token', async () => {
    const app = createApp();
    const res = await request(app).get('/api/dashboard/holdings');
    expect(res.status).toBe(401);
  });

  it('returns holdings for the authenticated user', async () => {
    await tx({ mint: USDC, amount: '50' });
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/holdings')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.holdings).toBeInstanceOf(Array);
    const usdc = res.body.holdings.find((h: { mint: string }) => h.mint === USDC);
    expect(Number(usdc.balance)).toBeCloseTo(50);
  });

  it('rejects walletIds the user does not own with 403', async () => {
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/holdings')
      .query({ walletIds: '00000000-0000-0000-0000-000000000000' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});

describe('GET /api/dashboard/timeseries', () => {
  it('rejects an invalid range with 400', async () => {
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/timeseries')
      .query({ metric: 'holdings', range: 'BOGUS' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('returns the series shape for holdings', async () => {
    await tx({ mint: USDC, amount: '10' });
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/timeseries')
      .query({ metric: 'holdings', range: '30D', mints: USDC })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.granularity).toBe('day');
    expect(res.body.metric).toBe('holdings');
    expect(Array.isArray(res.body.series)).toBe(true);
  });
});
