/**
 * Meteora adapter shape + happy/error-path tests.
 *
 * Mirrors the Kamino adapter test pattern: inject a `sdkOverride` via the
 * factory and stub only the SDK methods the adapter actually calls. We
 * never hit the network; live integration is exercised by the probe
 * script (`scripts/meteora-probe.ts`) against real wallets.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  createMeteoraClient,
  _resetMeteoraCachesForTests,
  type MeteoraSdkModules,
} from '../src/adapters/meteora.js';

// ─── Test fixtures ─────────────────────────────────────────────────────────

const ADDR_OWNER = '4xS9bU3SgyExgyMyZJ1WkUk3GfaKaEXLghJWjpMqQbnD';
const ADDR_OWNER_2 = '7yFVfFT2JbeQdW5fCpt1iHF7Ce4AShXW2wr46h7ZdMUE';
const MINT_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT_USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const LB_PAIR = 'D2ze4v7YYmBPfrDzA3XrFm4rvsmtDqoVJ4twdHS7QB98';
const POSITION_DLMM = '3xv9YafBkkArURbBzWTXn5UDmksBq8FFxiuSaVvinSCk';
const POOL_DAMM = 'PoolDammV2Address1111111111111111111111111111';
const POSITION_DAMM = 'PositionDammV2Address11111111111111111111111';
const NFT_DAMM = 'PositionNftDammV2Address111111111111111111111';
const M3M3_VAULT = 'GndzrVMimNnhR8p4Ks467GNK4LHbUU3ngcByeDZhbiBd';
const MINT_M3M3 = 'M3M3pSFptfpZYnWNUgAbyWzKKgPo5d1eWmX6tbiSF2K';

// ─── Stubs ─────────────────────────────────────────────────────────────────

class FakeBN {
  constructor(public v: string | number | { toString(): string }) {
    this.v = typeof v === 'object' ? v.toString() : v;
  }
  add(o: FakeBN): FakeBN { return new FakeBN(BigInt(this.toString()) + BigInt(o.toString())); }
  toString(): string {
    const n = typeof this.v === 'bigint' ? this.v.toString() : String(this.v);
    return n;
  }
  isZero(): boolean { return this.toString() === '0'; }
}

interface MintInfo { decimals: number }

interface DlmmPositionInfo {
  publicKey: string;
  lbPair: { activeId: number };
  tokenX: { mint: MintInfo; publicKey: { toString(): string } };
  tokenY: { mint: MintInfo; publicKey: { toString(): string } };
  lbPairPositionsData: Array<{
    publicKey: { toString(): string };
    positionData: {
      totalXAmount: string;
      totalYAmount: string;
      lowerBinId: number;
      upperBinId: number;
      feeX: { toString(): string };
      feeY: { toString(): string };
    };
  }>;
}

interface DammV2Position {
  positionNftAccount: { toString(): string };
  position: { toString(): string };
  positionState: {
    pool: { toString(): string };
    unlockedLiquidity: { toString(): string };
    permanentLockedLiquidity: { toString(): string };
    vestedLiquidity: { toString(): string };
  };
}

interface DammV2Pool {
  tokenAMint: { toString(): string };
  tokenBMint: { toString(): string };
  sqrtPrice: { toString(): string };
  sqrtMinPrice: { toString(): string };
  sqrtMaxPrice: { toString(): string };
  liquidity: { toString(): string };
  collectFeeMode: number;
}

interface M3m3Entry {
  stake: {
    owner: { toString(): string };
    vault: { toString(): string };
    stakeAmount: { toString(): string };
  };
  vault: {
    stakeMint: { toString(): string };
    quoteMint: { toString(): string };
    pool: { toString(): string };
  };
  unclaimFee: {
    feeA: { toString(): string };
    feeB: { toString(): string };
  };
}

/**
 * Build a fake `getMultipleAccountsInfo` that returns SPL Mint account
 * data with the right decimals byte at offset 44. Used by both DAMM v2
 * and m3m3 to resolve token decimals.
 */
function fakeMintAccount(decimals: number): { data: Uint8Array } {
  const buf = new Uint8Array(82);
  buf[44] = decimals;
  return { data: buf };
}

function mkSdkOverride(opts: {
  dlmmByPair?: Map<string, DlmmPositionInfo>;
  dlmmThrows?: boolean;
  dammPositions?: DammV2Position[];
  dammPoolStates?: Map<string, DammV2Pool>;
  dammWithdrawQuote?: (totalLiq: { toString(): string }) => { outAmountA: { toString(): string }; outAmountB: { toString(): string } };
  dammThrows?: boolean;
  m3m3Entries?: M3m3Entry[];
  m3m3Throws?: boolean;
  decimalsByMint?: Map<string, number>;
}): MeteoraSdkModules {
  // ── web3 stub ──
  const web3 = {
    PublicKey: class {
      constructor(public v: string) {}
      toString(): string { return this.v; }
      toBase58(): string { return this.v; }
    },
    Connection: class {
      constructor(_url: string, _commitment: string) {}
      async getMultipleAccountsInfo(pks: Array<{ v: string }>): Promise<Array<{ data: Uint8Array } | null>> {
        return pks.map((pk) => {
          const dec = opts.decimalsByMint?.get(pk.v);
          return dec !== undefined ? fakeMintAccount(dec) : null;
        });
      }
    },
  } as unknown as MeteoraSdkModules['web3'];

  // ── BN stub ──
  const BN = FakeBN as unknown as MeteoraSdkModules['BN'];

  // ── DLMM stub ──
  const dlmm = {
    async getAllLbPairPositionsByUser(_conn: unknown, _user: unknown) {
      if (opts.dlmmThrows) throw new Error('mock dlmm failure');
      return opts.dlmmByPair ?? new Map();
    },
  } as unknown as MeteoraSdkModules['dlmm'];

  // ── cp-amm stub ──
  const CpAmmCtor = function () {
    return {
      async getPositionsByUser() {
        if (opts.dammThrows) throw new Error('mock damm_v2 failure');
        return opts.dammPositions ?? [];
      },
      async fetchPoolState(pk: { v: string }) {
        const s = opts.dammPoolStates?.get(pk.v);
        if (!s) throw new Error('no pool state for ' + pk.v);
        return s;
      },
      getWithdrawQuote(params: { liquidityDelta: { toString(): string } }) {
        return opts.dammWithdrawQuote
          ? opts.dammWithdrawQuote(params.liquidityDelta)
          : { outAmountA: { toString: () => '0' }, outAmountB: { toString: () => '0' } };
      },
    };
  } as unknown as MeteoraSdkModules['cpAmm']['CpAmm'];
  const cpAmm = { CpAmm: CpAmmCtor } as unknown as MeteoraSdkModules['cpAmm'];

  // ── m3m3 stub ──
  const StakeForFee = {
    async getAllStakedVaultByUser(_conn: unknown, _user: unknown) {
      if (opts.m3m3Throws) throw new Error('mock m3m3 failure');
      return opts.m3m3Entries ?? [];
    },
  };
  const m3m3 = { default: StakeForFee } as unknown as MeteoraSdkModules['m3m3'];

  return { web3, BN, dlmm, cpAmm, m3m3 };
}

beforeEach(() => _resetMeteoraCachesForTests());

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('createMeteoraClient', () => {
  it('returns a single dlmm row per pair, summing token amounts and aggregating bin range across user positions', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR,
        lbPair: { activeId: 5 },
        // SDK: tokenX.publicKey is the mint (not the reserve PDA).
        tokenX: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDT } },
        tokenY: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDC } },
        lbPairPositionsData: [
          {
            publicKey: { toString: () => POSITION_DLMM },
            positionData: {
              totalXAmount: '10000000',     // 10 USDT (6 decimals)
              totalYAmount: '5000000',      // 5 USDC (6 decimals)
              lowerBinId: -10,
              upperBinId: 10,
              feeX: { toString: () => '100000' },  // 0.1 USDT
              feeY: { toString: () => '50000' },   // 0.05 USDC
            },
          },
          {
            publicKey: { toString: () => 'SecondPos1111111111111111111111111111111111' },
            positionData: {
              totalXAmount: '2000000',
              totalYAmount: '1000000',
              lowerBinId: 0,
              upperBinId: 30,
              feeX: { toString: () => '0' },
              feeY: { toString: () => '0' },
            },
          },
        ],
      }],
    ]);
    const sdk = mkSdkOverride({ dlmmByPair });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'dlmm') throw new Error('expected dlmm');
    expect(p.lbPair).toBe(LB_PAIR);
    expect(p.positionAddresses).toEqual([POSITION_DLMM, 'SecondPos1111111111111111111111111111111111']);
    // X = 10 + 2 = 12, Y = 5 + 1 = 6, both stables → valueUsd = 18.
    expect(Number(p.tokenX.amount)).toBeCloseTo(12);
    expect(Number(p.tokenY.amount)).toBeCloseTo(6);
    expect(p.tokenX.usd).toBeCloseTo(12);
    expect(p.tokenY.usd).toBeCloseTo(6);
    expect(p.valueUsd).toBeCloseTo(18);
    // Range: union — lower=-10, upper=30, active=5 → in range.
    expect(p.range).toEqual({ lowerBinId: -10, upperBinId: 30, activeBinId: 5, inRange: true });
    expect(Number(p.fees.x)).toBeCloseTo(0.1);
    expect(Number(p.fees.y)).toBeCloseTo(0.05);
  });

  it('emits a damm_v2 row priced from the SDK withdraw quote with stable underlyings pinned', async () => {
    const dammPositions: DammV2Position[] = [{
      positionNftAccount: { toString: () => NFT_DAMM },
      position: { toString: () => POSITION_DAMM },
      positionState: {
        pool: { toString: () => POOL_DAMM },
        unlockedLiquidity: { toString: () => '500000000' },
        permanentLockedLiquidity: { toString: () => '0' },
        vestedLiquidity: { toString: () => '0' },
      },
    }];
    const dammPoolStates = new Map<string, DammV2Pool>([[POOL_DAMM, {
      tokenAMint: { toString: () => MINT_USDC },
      tokenBMint: { toString: () => MINT_USDT },
      sqrtPrice: { toString: () => '1' },
      sqrtMinPrice: { toString: () => '0' },
      sqrtMaxPrice: { toString: () => '2' },
      liquidity: { toString: () => '500000000' },
      collectFeeMode: 0,
    }]]);
    const sdk = mkSdkOverride({
      dammPositions,
      dammPoolStates,
      // 100 USDC + 100 USDT redeemable on close.
      dammWithdrawQuote: () => ({
        outAmountA: { toString: () => '100000000' }, // 100 USDC (6 decimals)
        outAmountB: { toString: () => '100000000' }, // 100 USDT (6 decimals)
      }),
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_USDT, 6]]),
    });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'damm_v2') throw new Error('expected damm_v2');
    expect(p.pool).toBe(POOL_DAMM);
    expect(p.positionAddress).toBe(POSITION_DAMM);
    expect(p.positionNftAccount).toBe(NFT_DAMM);
    expect(p.tokenA.mint).toBe(MINT_USDC);
    expect(p.tokenB.mint).toBe(MINT_USDT);
    expect(Number(p.tokenA.amount)).toBeCloseTo(100);
    expect(Number(p.tokenB.amount)).toBeCloseTo(100);
    expect(p.tokenA.usd).toBeCloseTo(100);
    expect(p.tokenB.usd).toBeCloseTo(100);
    expect(p.valueUsd).toBeCloseTo(200);
  });

  it('emits an m3m3_stake row with native-unit staked amount and folds rewards by mint, pinning USD only for stable stake mints', async () => {
    // Non-stable stake mint (M3M3 token, 9 decimals): valueUsd left at 0,
    // dashboard top-up will price it. Both fee tokens emitted as rewards.
    const m3m3Entries: M3m3Entry[] = [{
      stake: {
        owner: { toString: () => ADDR_OWNER_2 },
        vault: { toString: () => M3M3_VAULT },
        stakeAmount: { toString: () => '195353024931' }, // ≈ 195.353024931 M3M3
      },
      vault: {
        stakeMint: { toString: () => MINT_M3M3 },
        quoteMint: { toString: () => MINT_SOL },
        pool: { toString: () => POOL_DAMM },
      },
      unclaimFee: {
        feeA: { toString: () => '500000000' }, // 0.5 M3M3 fee in stake-token
        feeB: { toString: () => '0' },         // no SOL fee
      },
    }];
    const sdk = mkSdkOverride({
      m3m3Entries,
      decimalsByMint: new Map([[MINT_M3M3, 9], [MINT_SOL, 9]]),
    });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER_2);

    expect(positions).toHaveLength(1);
    const p = positions[0]!;
    if (p.kind !== 'm3m3_stake') throw new Error('expected m3m3_stake');
    expect(p.vaultAddress).toBe(M3M3_VAULT);
    expect(p.stakedMint).toBe(MINT_M3M3);
    expect(p.stakedDecimals).toBe(9);
    expect(Number(p.stakedAmount)).toBeCloseTo(195.353024931);
    // Non-stable mint → adapter does not assign USD (dashboard tops it up).
    expect(p.valueUsd).toBe(0);
    expect(p.rewards).toHaveLength(1);
    expect(p.rewards[0]!.mint).toBe(MINT_M3M3);
    expect(Number(p.rewards[0]!.amount)).toBeCloseTo(0.5);
  });

  it('continues to return DLMM and m3m3 when the DAMM v2 branch throws', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR,
        lbPair: { activeId: 0 },
        tokenX: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDC } },
        tokenY: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDT } },
        lbPairPositionsData: [{
          publicKey: { toString: () => POSITION_DLMM },
          positionData: {
            totalXAmount: '1000000', totalYAmount: '1000000',
            lowerBinId: -5, upperBinId: 5,
            feeX: { toString: () => '0' }, feeY: { toString: () => '0' },
          },
        }],
      }],
    ]);
    const m3m3Entries: M3m3Entry[] = [{
      stake: {
        owner: { toString: () => ADDR_OWNER },
        vault: { toString: () => M3M3_VAULT },
        stakeAmount: { toString: () => '1000000000' },
      },
      vault: {
        stakeMint: { toString: () => MINT_USDC },
        quoteMint: { toString: () => MINT_SOL },
        pool: { toString: () => POOL_DAMM },
      },
      unclaimFee: { feeA: { toString: () => '0' }, feeB: { toString: () => '0' } },
    }];
    const sdk = mkSdkOverride({
      dlmmByPair,
      dammThrows: true,
      m3m3Entries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);

    const kinds = positions.map((p) => p.kind).sort();
    expect(kinds).toContain('dlmm');
    expect(kinds).toContain('m3m3_stake');
    expect(kinds).not.toContain('damm_v2');
  });

  it('continues to return DLMM and DAMM v2 when m3m3 throws', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR, lbPair: { activeId: 0 },
        tokenX: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDC } },
        tokenY: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDT } },
        lbPairPositionsData: [{
          publicKey: { toString: () => POSITION_DLMM },
          positionData: {
            totalXAmount: '5000000', totalYAmount: '5000000',
            lowerBinId: 0, upperBinId: 0,
            feeX: { toString: () => '0' }, feeY: { toString: () => '0' },
          },
        }],
      }],
    ]);
    const sdk = mkSdkOverride({ dlmmByPair, m3m3Throws: true });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const kinds = positions.map((p) => p.kind);
    expect(kinds).toContain('dlmm');
    expect(kinds).not.toContain('m3m3_stake');
  });

  it('drops dlmm rows where both totalXAmount and totalYAmount are zero (closed but not yet removed)', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR, lbPair: { activeId: 0 },
        tokenX: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDC } },
        tokenY: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDT } },
        lbPairPositionsData: [{
          publicKey: { toString: () => POSITION_DLMM },
          positionData: {
            totalXAmount: '0', totalYAmount: '0',
            lowerBinId: 0, upperBinId: 0,
            feeX: { toString: () => '0' }, feeY: { toString: () => '0' },
          },
        }],
      }],
    ]);
    const sdk = mkSdkOverride({ dlmmByPair });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions).toHaveLength(0);
  });

  it('caches getPositions per wallet for the configured TTL', async () => {
    let dlmmCallCount = 0;
    const dlmmByPair = new Map<string, DlmmPositionInfo>();
    const sdkBase = mkSdkOverride({ dlmmByPair });
    const sdk: MeteoraSdkModules = {
      ...sdkBase,
      dlmm: {
        async getAllLbPairPositionsByUser(): Promise<Map<string, DlmmPositionInfo>> {
          dlmmCallCount += 1;
          return new Map();
        },
      } as unknown as MeteoraSdkModules['dlmm'],
    };
    const client = createMeteoraClient({
      rpcUrl: 'http://stub',
      sdkOverride: sdk,
      cacheTtlMs: 60_000,
    });
    await client.getPositions(ADDR_OWNER);
    await client.getPositions(ADDR_OWNER);
    expect(dlmmCallCount).toBe(1);
  });

  it('getNetUsd sums valueUsd across all kinds (no negative legs in v1)', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR, lbPair: { activeId: 0 },
        tokenX: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDC } },
        tokenY: { mint: { decimals: 6 }, publicKey: { toString: () => MINT_USDT } },
        lbPairPositionsData: [{
          publicKey: { toString: () => POSITION_DLMM },
          positionData: {
            totalXAmount: '5000000', totalYAmount: '5000000',
            lowerBinId: 0, upperBinId: 0,
            feeX: { toString: () => '0' }, feeY: { toString: () => '0' },
          },
        }],
      }],
    ]);
    const m3m3Entries: M3m3Entry[] = [{
      stake: {
        owner: { toString: () => ADDR_OWNER },
        vault: { toString: () => M3M3_VAULT },
        stakeAmount: { toString: () => '7000000' }, // 7 USDC
      },
      vault: {
        stakeMint: { toString: () => MINT_USDC },
        quoteMint: { toString: () => MINT_SOL },
        pool: { toString: () => POOL_DAMM },
      },
      unclaimFee: { feeA: { toString: () => '0' }, feeB: { toString: () => '0' } },
    }];
    const sdk = mkSdkOverride({
      dlmmByPair,
      m3m3Entries,
      decimalsByMint: new Map([[MINT_USDC, 6], [MINT_SOL, 9]]),
    });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const net = await client.getNetUsd(ADDR_OWNER);
    // 5 + 5 (DLMM) + 7 (m3m3, USDC pinned to $1) = 17.
    expect(net).toBeCloseTo(17);
  });

  // Tests where BONK isn't a stable but appears as fee mint — covers the
  // non-stable code path of priceLeg even though it's currently always 0.
  it('marks non-stable mints as valueUsd=0 inside the leg, leaving them for dashboard top-up', async () => {
    const dlmmByPair = new Map<string, DlmmPositionInfo>([
      [LB_PAIR, {
        publicKey: LB_PAIR, lbPair: { activeId: 0 },
        tokenX: { mint: { decimals: 5 }, publicKey: { toString: () => MINT_BONK } },
        tokenY: { mint: { decimals: 9 }, publicKey: { toString: () => MINT_SOL } },
        lbPairPositionsData: [{
          publicKey: { toString: () => POSITION_DLMM },
          positionData: {
            totalXAmount: '100000000',  // 1000 BONK
            totalYAmount: '1000000000', // 1 SOL
            lowerBinId: 0, upperBinId: 0,
            feeX: { toString: () => '0' }, feeY: { toString: () => '0' },
          },
        }],
      }],
    ]);
    const sdk = mkSdkOverride({ dlmmByPair });
    const client = createMeteoraClient({ rpcUrl: 'http://stub', sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const p = positions[0]!;
    if (p.kind !== 'dlmm') throw new Error('expected dlmm');
    expect(p.tokenX.mint).toBe(MINT_BONK);
    expect(Number(p.tokenX.amount)).toBeCloseTo(1000);
    expect(p.tokenX.usd).toBe(0);
    expect(p.tokenY.usd).toBe(0);
    expect(p.valueUsd).toBe(0);
  });
});
