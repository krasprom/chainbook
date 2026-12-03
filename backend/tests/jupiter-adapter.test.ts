/**
 * Jupiter adapter shape + happy/error-path tests.
 *
 * Mirrors the Meteora adapter test pattern: inject a `sdkOverride` and a
 * stub `fetchImpl` so we never hit the network. Live integration is
 * exercised via the probe script (`scripts/jupiter-probe.ts`) against
 * real wallets.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  createJupiterClient,
  _resetJupiterCachesForTests,
  type JupiterSdkModules,
  type JupiterPerpsApiResponse,
} from '../src/adapters/jupiter.js';

// ─── Test fixtures ─────────────────────────────────────────────────────────

const ADDR_OWNER = '4xS9bU3SgyExgyMyZJ1WkUk3GfaKaEXLghJWjpMqQbnD';
const ADDR_OWNER_2 = '929uD14JKyFEtkkKMpYtW1FiMfXtXouG3itkfgcWCQD4';
const MINT_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT_USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const ORDER_PDA = 'Order11111111111111111111111111111111111111';
const ORDER_PDA_2 = 'Order22222222222222222222222222222222222222';
const DCA_PDA = 'DCA11111111111111111111111111111111111111111';
const PERP_POSITION = 'PerpP11111111111111111111111111111111111111';
const PERP_POSITION_SHORT = 'PerpS11111111111111111111111111111111111111';

// ─── Stubs ─────────────────────────────────────────────────────────────────

interface MintInfoStub { decimals: number }

interface FakePubkey { v: string; toString(): string; toBase58(): string }
function pk(v: string): FakePubkey {
  return { v, toString: () => v, toBase58: () => v };
}

interface FakeBN { toString(): string }
function bn(v: string | number | bigint): FakeBN {
  return { toString: () => String(v) };
}

interface LimitOrderEntry {
  publicKey: FakePubkey;
  account: {
    maker: FakePubkey;
    inputMint: FakePubkey;
    outputMint: FakePubkey;
    oriMakingAmount: FakeBN;
    oriTakingAmount: FakeBN;
    makingAmount: FakeBN;
    takingAmount: FakeBN;
    expiredAt: FakeBN | null;
  };
}

interface DcaEntry {
  publicKey: FakePubkey;
  account: {
    user: FakePubkey;
    inputMint: FakePubkey;
    outputMint: FakePubkey;
    idx: FakeBN;
    nextCycleAt: FakeBN;
    inDeposited: FakeBN;
    inWithdrawn: FakeBN;
    outWithdrawn: FakeBN;
    inUsed: FakeBN;
    outReceived: FakeBN;
    inAmountPerCycle: FakeBN;
    cycleFrequency: FakeBN;
    nextCycleAmountLeft: FakeBN;
    createdAt: FakeBN;
  };
}

/**
 * Build a fake `getMultipleAccountsInfo` that returns SPL Mint account
 * data with the right decimals byte at offset 44. Reused across DCA /
 * limit-order branches.
 */
function fakeMintAccount(decimals: number): { data: Uint8Array } {
  const buf = new Uint8Array(82);
  buf[44] = decimals;
  return { data: buf };
}

function mkSdkOverride(opts: {
  limitEntries?: LimitOrderEntry[];
  limitThrows?: boolean;
  dcaEntries?: DcaEntry[];
  dcaThrows?: boolean;
  decimalsByMint?: Map<string, number>;
}): JupiterSdkModules {
  const web3 = {
    PublicKey: class {
      constructor(public v: string) {}
      toString(): string { return this.v; }
      toBase58(): string { return this.v; }
    },
    Connection: class {
      constructor(_url: string, _commitment: string) {}
      async getMultipleAccountsInfo(pks: Array<{ v: string }>): Promise<Array<{ data: Uint8Array } | null>> {
        return pks.map((p) => {
          const dec = opts.decimalsByMint?.get(p.v);
          return dec !== undefined ? fakeMintAccount(dec) : null;
        });
      }
    },
  } as unknown as JupiterSdkModules['web3'];

  const limit = {
    async getAllOpenOrders(_filters: unknown[], _connection: unknown) {
      if (opts.limitThrows) throw new Error('mock limit failure');
      return opts.limitEntries ?? [];
    },
    ownerFilter(_pk: unknown) { return { memcmp: { offset: 8, bytes: '' } }; },
  } as unknown as JupiterSdkModules['limit'];

  const DcaCtor = function () {
    return {
      async getCurrentByUser(_user: unknown) {
        if (opts.dcaThrows) throw new Error('mock dca failure');
        return opts.dcaEntries ?? [];
      },
    };
  } as unknown as JupiterSdkModules['dca']['DCA'];

  return {
    web3,
    limit,
    dca: { DCA: DcaCtor } as unknown as JupiterSdkModules['dca'],
  };
}

function mkPerpsFetch(payload: JupiterPerpsApiResponse | { status: number }): typeof fetch {
  return (async () => {
    if ('status' in payload) {
      return new Response(null, { status: payload.status });
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as unknown as typeof fetch;
}

beforeEach(() => _resetJupiterCachesForTests());

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('createJupiterClient', () => {
  it('emits a limit_order row priced at $1 when input mint is a stable, decimals applied', async () => {
    const limitEntries: LimitOrderEntry[] = [{
      publicKey: pk(ORDER_PDA),
      account: {
        maker: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        oriMakingAmount: bn('100000000'),  // 100 USDC
        oriTakingAmount: bn('500000000'),  // 0.5 SOL
        makingAmount: bn('100000000'),
        takingAmount: bn('500000000'),
        expiredAt: null,
      },
    }];
    const sdk = mkSdkOverride({
      limitEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [], count: 0 }),
    });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'limit_order') throw new Error('expected limit_order');
    expect(p.orderAddress).toBe(ORDER_PDA);
    expect(p.inputMint).toBe(MINT_USDC);
    expect(p.outputMint).toBe(MINT_SOL);
    expect(Number(p.inputAmount)).toBeCloseTo(100);
    expect(Number(p.outputAmount)).toBeCloseTo(0.5);
    // USDC is stable → priced at $1 inside the adapter.
    expect(p.valueUsd).toBeCloseTo(100);
    // Limit price = 0.5 / 100 = 0.005 (USDC per SOL).
    expect(p.limitPrice).toBeCloseTo(0.005);
  });

  it('drops limit orders where remaining makingAmount is zero', async () => {
    const limitEntries: LimitOrderEntry[] = [{
      publicKey: pk(ORDER_PDA),
      account: {
        maker: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        oriMakingAmount: bn('100000000'),
        oriTakingAmount: bn('500000000'),
        makingAmount: bn('0'),  // fully filled
        takingAmount: bn('0'),
        expiredAt: null,
      },
    }];
    const sdk = mkSdkOverride({
      limitEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [] }),
    });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions).toHaveLength(0);
  });

  it('emits a non-stable limit_order with valueUsd=0 (dashboard top-up handles pricing)', async () => {
    const limitEntries: LimitOrderEntry[] = [{
      publicKey: pk(ORDER_PDA),
      account: {
        maker: pk(ADDR_OWNER),
        inputMint: pk(MINT_BONK),  // non-stable
        outputMint: pk(MINT_USDC),
        oriMakingAmount: bn('100000000'),  // 1000 BONK (5 decimals)
        oriTakingAmount: bn('5000000'),    // 5 USDC
        makingAmount: bn('100000000'),
        takingAmount: bn('5000000'),
        expiredAt: null,
      },
    }];
    const sdk = mkSdkOverride({
      limitEntries,
      decimalsByMint: new Map([[MINT_BONK, 5], [MINT_USDC, 6]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [] }),
    });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'limit_order') throw new Error('expected limit_order');
    expect(p.valueUsd).toBe(0);
    expect(Number(p.inputAmount)).toBeCloseTo(1000);
  });

  it('emits a dca row with locked = inDeposited − inUsed − inWithdrawn', async () => {
    const dcaEntries: DcaEntry[] = [{
      publicKey: pk(DCA_PDA),
      account: {
        user: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        idx: bn('0'),
        nextCycleAt: bn('1700000000'),
        inDeposited: bn('1000000000'),  // 1000 USDC deposited (6 dec)
        inUsed:      bn('200000000'),   // 200 USDC already swapped
        inWithdrawn: bn('100000000'),   // 100 USDC withdrawn early
        outWithdrawn: bn('0'),
        outReceived: bn('1000000000'),  // 1 SOL received so far
        inAmountPerCycle: bn('100000000'),  // 100 USDC per cycle
        cycleFrequency: bn('86400'),  // 1 day
        nextCycleAmountLeft: bn('100000000'),
        createdAt: bn('1699000000'),
      },
    }];
    const sdk = mkSdkOverride({
      dcaEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [] }),
    });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'dca') throw new Error('expected dca');
    expect(p.dcaAddress).toBe(DCA_PDA);
    expect(p.inputMint).toBe(MINT_USDC);
    // Locked = 1000 - 200 - 100 = 700 USDC.
    expect(Number(p.inputAmount)).toBeCloseTo(700);
    expect(p.valueUsd).toBeCloseTo(700);
    expect(p.cycleFrequencySeconds).toBe(86400);
    expect(p.nextCycleAt).toBe(1700000000);
  });

  it('drops dca when locked input is fully consumed', async () => {
    const dcaEntries: DcaEntry[] = [{
      publicKey: pk(DCA_PDA),
      account: {
        user: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        idx: bn('0'),
        nextCycleAt: bn('0'),
        inDeposited: bn('100000000'),
        inUsed:      bn('100000000'),  // fully spent
        inWithdrawn: bn('0'),
        outWithdrawn: bn('0'),
        outReceived: bn('0'),
        inAmountPerCycle: bn('100000000'),
        cycleFrequency: bn('86400'),
        nextCycleAmountLeft: bn('0'),
        createdAt: bn('0'),
      },
    }];
    const sdk = mkSdkOverride({
      dcaEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [] }),
    });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions).toHaveLength(0);
  });

  it('emits a perp_long row with positive valueUsd from the perps API', async () => {
    const sdk = mkSdkOverride({});
    const fetchImpl = mkPerpsFetch({
      dataList: [{
        positionPubkey: PERP_POSITION,
        side: 'long',
        marketMint: MINT_SOL,
        sizeUsd: '5000',
        collateralUsd: '500',
        pnlUsd: '120.5',
        liquidationPrice: '85',
        openPrice: '160',
      }],
      count: 1,
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl,
    });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'perp_long') throw new Error('expected perp_long');
    expect(p.side).toBe('long');
    expect(p.sideMint).toBe(MINT_SOL);
    expect(p.sizeUsd).toBe(5000);
    expect(p.collateralUsd).toBe(500);
    expect(p.pnlUsd).toBe(120.5);
    expect(p.leverage).toBe(10);
    // Long → +sizeUsd (signed for net-USD math).
    expect(p.valueUsd).toBe(5000);
  });

  it('emits a perp_short row with negative valueUsd so longs and shorts net cleanly', async () => {
    const sdk = mkSdkOverride({});
    const fetchImpl = mkPerpsFetch({
      dataList: [
        {
          positionPubkey: PERP_POSITION,
          side: 'long',
          marketMint: MINT_SOL,
          sizeUsd: '5000',
          collateralUsd: '500',
          pnlUsd: '0',
        },
        {
          positionPubkey: PERP_POSITION_SHORT,
          side: 'short',
          marketMint: MINT_SOL,
          sizeUsd: '5000',
          collateralUsd: '500',
          pnlUsd: '0',
        },
      ],
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl,
    });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions).toHaveLength(2);
    const long = positions.find((p) => p.kind === 'perp_long')!;
    const short = positions.find((p) => p.kind === 'perp_short')!;
    expect(long.valueUsd).toBe(5000);
    expect(short.valueUsd).toBe(-5000);
    // Hedged net = 0.
    const net = await client.getNetUsd(ADDR_OWNER);
    expect(net).toBe(0);
  });

  it('continues to return DCA + perps when limit_order branch throws', async () => {
    const dcaEntries: DcaEntry[] = [{
      publicKey: pk(DCA_PDA),
      account: {
        user: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        idx: bn('0'),
        nextCycleAt: bn('1700000000'),
        inDeposited: bn('1000000000'),
        inUsed:      bn('0'),
        inWithdrawn: bn('0'),
        outWithdrawn: bn('0'),
        outReceived: bn('0'),
        inAmountPerCycle: bn('100000000'),
        cycleFrequency: bn('86400'),
        nextCycleAmountLeft: bn('100000000'),
        createdAt: bn('0'),
      },
    }];
    const sdk = mkSdkOverride({
      limitThrows: true,
      dcaEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const fetchImpl = mkPerpsFetch({
      dataList: [{
        positionPubkey: PERP_POSITION,
        side: 'long',
        marketMint: MINT_SOL,
        sizeUsd: '1000',
        collateralUsd: '200',
        pnlUsd: '0',
      }],
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl,
    });
    const positions = await client.getPositions(ADDR_OWNER);
    const kinds = positions.map((p) => p.kind).sort();
    expect(kinds).toContain('dca');
    expect(kinds).toContain('perp_long');
    expect(kinds).not.toContain('limit_order');
  });

  it('continues to return limit + DCA when perps API returns a non-2xx', async () => {
    const limitEntries: LimitOrderEntry[] = [{
      publicKey: pk(ORDER_PDA),
      account: {
        maker: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        oriMakingAmount: bn('100000000'),
        oriTakingAmount: bn('500000000'),
        makingAmount: bn('100000000'),
        takingAmount: bn('500000000'),
        expiredAt: null,
      },
    }];
    const sdk = mkSdkOverride({
      limitEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ status: 503 }),
    });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions).toHaveLength(1);
    expect(positions[0]!.kind).toBe('limit_order');
  });

  it('caches getPositions per wallet for the configured TTL', async () => {
    let limitCalls = 0;
    const sdkBase = mkSdkOverride({});
    const sdk: JupiterSdkModules = {
      ...sdkBase,
      limit: {
        async getAllOpenOrders() { limitCalls += 1; return []; },
        ownerFilter() { return {}; },
      } as unknown as JupiterSdkModules['limit'],
    };
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl: mkPerpsFetch({ dataList: [] }),
      cacheTtlMs: 60_000,
    });
    await client.getPositions(ADDR_OWNER);
    await client.getPositions(ADDR_OWNER);
    expect(limitCalls).toBe(1);
  });

  it('getNetUsd sums valueUsd including signed perp sides and stable-pinned input balances', async () => {
    const limitEntries: LimitOrderEntry[] = [{
      publicKey: pk(ORDER_PDA),
      account: {
        maker: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDT),
        outputMint: pk(MINT_SOL),
        oriMakingAmount: bn('50000000'),
        oriTakingAmount: bn('250000000'),
        makingAmount: bn('50000000'),  // 50 USDT
        takingAmount: bn('250000000'),
        expiredAt: null,
      },
    }];
    const dcaEntries: DcaEntry[] = [{
      publicKey: pk(DCA_PDA),
      account: {
        user: pk(ADDR_OWNER),
        inputMint: pk(MINT_USDC),
        outputMint: pk(MINT_SOL),
        idx: bn('0'),
        nextCycleAt: bn('0'),
        inDeposited: bn('200000000'),  // 200 USDC
        inUsed:      bn('0'),
        inWithdrawn: bn('0'),
        outWithdrawn: bn('0'),
        outReceived: bn('0'),
        inAmountPerCycle: bn('20000000'),
        cycleFrequency: bn('86400'),
        nextCycleAmountLeft: bn('20000000'),
        createdAt: bn('0'),
      },
    }];
    const sdk = mkSdkOverride({
      limitEntries,
      dcaEntries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_USDT, 6], [MINT_SOL, 9]]),
    });
    const fetchImpl = mkPerpsFetch({
      dataList: [{
        positionPubkey: PERP_POSITION,
        side: 'long',
        marketMint: MINT_SOL,
        sizeUsd: '300',
        collateralUsd: '60',
        pnlUsd: '0',
      }],
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl,
    });
    // 50 (limit, USDT $1) + 200 (dca, USDC $1) + 300 (perp long) = 550.
    const net = await client.getNetUsd(ADDR_OWNER);
    expect(net).toBeCloseTo(550);
  });

  it('skips perp rows with zero or missing sizeUsd / sideMint / positionPubkey', async () => {
    const sdk = mkSdkOverride({});
    const fetchImpl = mkPerpsFetch({
      dataList: [
        // missing positionPubkey
        { side: 'long', marketMint: MINT_SOL, sizeUsd: '100' },
        // missing sideMint
        { positionPubkey: PERP_POSITION, side: 'long', sizeUsd: '100' },
        // zero size
        { positionPubkey: PERP_POSITION_SHORT, side: 'short', marketMint: MINT_SOL, sizeUsd: '0' },
        // valid one
        { positionPubkey: PERP_POSITION, side: 'long', marketMint: MINT_SOL, sizeUsd: '50' },
      ],
    });
    const client = createJupiterClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      fetchImpl,
    });
    const positions = await client.getPositions(ADDR_OWNER_2);
    expect(positions).toHaveLength(1);
    expect(positions[0]!.kind).toBe('perp_long');
  });
});
