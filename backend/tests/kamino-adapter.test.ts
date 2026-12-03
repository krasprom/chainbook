/**
 * Kamino adapter shape + happy/error-path tests.
 *
 * The Kamino SDKs are deep and chained (KaminoMarket loads reserves, vaults
 * load state, kliquidity strategy loads share-data). We don't try to
 * reconstruct the full SDK surface — instead we inject a `sdkOverride` via
 * the factory and stub only the methods the adapter actually calls.
 *
 * Live integration is intentionally NOT covered here; run scripts/kamino-probe.ts
 * against a real wallet for that.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  createKaminoClient,
  _resetKaminoCachesForTests,
  type KaminoSdkModules,
} from '../src/adapters/kamino.js';

// ─── Decimal stub ──────────────────────────────────────────────────────────
// The Kamino SDKs return decimal.js values; only `toString()`, `toNumber()`,
// `add()`, `mul()`, `lte()` are exercised by the adapter.
class FakeDecimal {
  constructor(public v: number) {}
  add(o: FakeDecimal): FakeDecimal { return new FakeDecimal(this.v + o.v); }
  plus(o: FakeDecimal): FakeDecimal { return new FakeDecimal(this.v + o.v); }
  mul(o: FakeDecimal): FakeDecimal { return new FakeDecimal(this.v * o.v); }
  times(n: number): FakeDecimal { return new FakeDecimal(this.v * n); }
  lte(n: number): boolean { return this.v <= n; }
  gt(n: number): boolean { return this.v > n; }
  toString(): string { return String(this.v); }
  toNumber(): number { return this.v; }
  toFixed(_p: number): string { return String(this.v); }
}

const D = (n: number): FakeDecimal => new FakeDecimal(n);

const ADDR_OWNER = '4xS9bU3SgyExgyMyZJ1WkUk3GfaKaEXLghJWjpMqQbnD';
const ADDR_MARKET = '7u3HeHme9CzdSE3kKpYPDLg9eVH4N2YvcdLfjUeBnzA8';
const ADDR_OBLIG = 'F4VtSxdYxGrbtGMjVrHbECaBCBu44ifQrG3LYdj33gKZ';
const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const VAULT_ADDR = '4UpD2fh7xH3VP9QQaXtsS1YY3bxzWhtfpks7FatyKvdY';
const SHARES_MINT = 'B5DkQc8a8fCqGd1RAi8YQjrzeqsZQQEEKEvRGdZqQyjU';
const STRATEGY_ADDR = 'GPXDcSEZxXgQB4hb6QzS3kTKQ8DduPNHmqqEYS9zaCkA';
const SHARE_MINT_CLMM = 'A6r6vXmpYgnXhkqFhvFPMcyFWf8B1eDtWXeJEy3Mn7Aq';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT_KMNO = 'KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS';
const FARM_KMNO = '2sFZDpBn4sA42uNbAD6QzQ98rPSmqnPyksYe6SJKVvay';
const USERSTATE_KMNO = 'Fyq7sCQaegrCB4daQF5ZQMkVXXvx5jWSzkq9pCw7wXJ5';
const FARM_KVAULT_AUTO = '8a3R6RsnjsbW2C1yEsUJQNoduqhi81AyuhMUD5A6wcgr';
const FARM_POINTS = '6Y9fzrWzGZaxdAJ2eWRg9UZpL3kqPDiVXAb67KJpWdUg';
const SYS = '11111111111111111111111111111111';

interface MockObligation {
  obligationAddress: { toString(): string };
  obligationTag: number;
  deposits: Map<string, unknown>;
  borrows: Map<string, unknown>;
  refreshedStats: { netAccountValue: FakeDecimal; loanToValue: FakeDecimal; liquidationLtv: FakeDecimal };
}

function obligPosition(mint: string, amount: number, marketValue: number) {
  return {
    reserveAddress: { toString: () => 'reserve_' + mint },
    mintAddress: { toString: () => mint },
    amount: D(amount * 1e9),       // raw lamports-style
    mintFactor: D(1e9),
    marketValueRefreshed: D(marketValue),
  };
}

interface MockFarmUserState {
  key: { toString(): string };
  userState: {
    farmState: { toString(): string };
    activeStakeScaled: { toString(): string; isZero?: () => boolean };
    pendingDepositStakeScaled: { toString(): string; isZero?: () => boolean };
    rewardsIssuedUnclaimed: Array<{ isZero(): boolean; toString(): string }>;
  };
}

interface MockFarmAndKey {
  key: { toString(): string };
  farmState: {
    token: { mint: { toString(): string }; decimals: { toString(): string } };
    rewardInfos: Array<{ token: { mint: { toString(): string }; decimals: { toString(): string } } }>;
    vaultId: { toString(): string };
    strategyId: { toString(): string };
    lockingDuration: { toString(): string };
    lockingStartTimestamp: { toString(): string };
  };
}

function mkSdkOverride(opts: {
  obligations?: MockObligation[];
  vaultShares?: Map<string, { unstakedShares: FakeDecimal; stakedShares: FakeDecimal; totalShares: FakeDecimal }>;
  vaultStates?: Map<string, { tokenMint: { toString(): string }; sharesMint: { toString(): string }; exchangeRate: FakeDecimal }>;
  clmmPositions?: Array<{ strategy: string; shareMint: string; sharesAmount: FakeDecimal; strategyDex: number }>;
  clmmStrategies?: Map<string, { tokenAMint: { toString(): string }; tokenBMint: { toString(): string }; tokenAMintDecimals: number; tokenBMintDecimals: number; sharesIssued: bigint }>;
  clmmShareData?: Map<string, { balance: { tokenAAmounts: FakeDecimal; tokenBAmounts: FakeDecimal; prices: { aPrice: FakeDecimal | null; bPrice: FakeDecimal | null; poolPrice: FakeDecimal; lowerPrice: FakeDecimal; upperPrice: FakeDecimal } } }>;
  clmmRange?: Map<string, { lowerPrice: FakeDecimal; upperPrice: FakeDecimal }>;
  throwOnVaults?: boolean;
  farmUserStates?: MockFarmUserState[];
  farmStates?: MockFarmAndKey[];
  throwOnFarms?: boolean;
}): KaminoSdkModules {
  const kit = {
    address: (s: string) => s,
    createSolanaRpc: (_url: string) => ({} as unknown),
  } as unknown as KaminoSdkModules['kit'];

  const KaminoMarketLoad = async () => ({
    getAllUserObligations: async () => opts.obligations ?? [],
  });
  // Class with private constructor — assign load as static.
  const KaminoMarket = function () {} as unknown as KaminoSdkModules['klend']['KaminoMarket'];
  (KaminoMarket as unknown as { load: typeof KaminoMarketLoad }).load = KaminoMarketLoad;

  const KaminoManagerCtor = function (this: { _rpc: unknown }) { this._rpc = null; } as unknown as KaminoSdkModules['klend']['KaminoManager'];
  (KaminoManagerCtor as unknown as { prototype: { getUserSharesBalanceAllVaults: (owner: string) => Promise<unknown> } }).prototype.getUserSharesBalanceAllVaults = async () => {
    if (opts.throwOnVaults) throw new Error('mock vault failure');
    return opts.vaultShares ?? new Map();
  };

  const KaminoVaultCtor = function (this: { _addr: string }, _rpc: unknown, addr: { toString(): string }) {
    this._addr = addr.toString();
  } as unknown as KaminoSdkModules['klend']['KaminoVault'];
  (KaminoVaultCtor as unknown as { prototype: { getState: () => Promise<unknown>; getExchangeRate: () => Promise<FakeDecimal> } }).prototype.getState = async function (this: { _addr: string }) {
    const s = opts.vaultStates?.get(this._addr);
    if (!s) throw new Error(`no vault state for ${this._addr}`);
    return s;
  };
  (KaminoVaultCtor as unknown as { prototype: { getExchangeRate: () => Promise<FakeDecimal> } }).prototype.getExchangeRate = async function (this: { _addr: string }) {
    const s = opts.vaultStates?.get(this._addr);
    return s?.exchangeRate ?? D(1);
  };

  const klend = {
    KaminoMarket,
    KaminoManager: KaminoManagerCtor,
    KaminoVault: KaminoVaultCtor,
    DEFAULT_RECENT_SLOT_DURATION_MS: 400,
    getProgramId: () => 'KaminoLendProgID',
  } as unknown as KaminoSdkModules['klend'];

  const KaminoCtor = function (this: unknown) {} as unknown as KaminoSdkModules['kliquidity']['Kamino'];
  (KaminoCtor as unknown as { prototype: { getUserPositions: (owner: string) => Promise<unknown[]> } }).prototype.getUserPositions = async () => opts.clmmPositions ?? [];
  (KaminoCtor as unknown as { prototype: { getStrategyByAddress: (addr: string) => Promise<unknown> } }).prototype.getStrategyByAddress = async (addr: string) => opts.clmmStrategies?.get(addr) ?? null;
  (KaminoCtor as unknown as { prototype: { getStrategyShareData: (addr: string) => Promise<unknown> } }).prototype.getStrategyShareData = async (addr: string) => {
    const sd = opts.clmmShareData?.get(addr);
    if (!sd) throw new Error('no share data');
    return sd;
  };
  (KaminoCtor as unknown as { prototype: { getStrategyRange: (addr: string) => Promise<unknown> } }).prototype.getStrategyRange = async (addr: string) => {
    const r = opts.clmmRange?.get(addr);
    if (!r) throw new Error('no range');
    return r;
  };

  const kliquidity = { Kamino: KaminoCtor } as unknown as KaminoSdkModules['kliquidity'];

  const utils = {
    numberToDex: (n: number) => (['ORCA', 'RAYDIUM', 'METEORA'][n] ?? 'ORCA'),
  } as unknown as KaminoSdkModules['utils'];

  // Farms SDK mock: matches the surface used by fetchFarmStakePositions.
  const FarmsCtor = function () {} as unknown as KaminoSdkModules['farms']['Farms'];
  (FarmsCtor as unknown as { prototype: { getAllUserStatesForUser: (owner: string) => Promise<unknown[]> } }).prototype.getAllUserStatesForUser = async () => {
    if (opts.throwOnFarms) throw new Error('mock farms failure');
    return opts.farmUserStates ?? [];
  };
  (FarmsCtor as unknown as { prototype: { getAllFarmStatesByPubkeys: (keys: unknown[]) => Promise<unknown[]> } }).prototype.getAllFarmStatesByPubkeys = async () =>
    opts.farmStates ?? [];

  // lamportsToCollDecimal(value, decimals) → Decimal(value / 10^decimals).
  // scaleDownWads(BN) → number(BN/10^18). Together they take a `value × WAD`
  // BN-like to native units. We model the chained call lamportsToCollDecimal(
  // scaleDownWads(scaledBN), decimals) as one division-by-(WAD × 10^decimals).
  // For tests we precompute the intended native value and pass it through.
  const farms = {
    Farms: FarmsCtor,
    lamportsToCollDecimal: (amount: { toString(): string } | string | number, decimals: number) => {
      const n = Number((amount as { toString(): string }).toString?.() ?? amount);
      return new FakeDecimal(n / Math.pow(10, decimals));
    },
    scaleDownWads: (value: { toString(): string }) => Number(value.toString()) / 1e18,
  } as unknown as KaminoSdkModules['farms'];

  return { kit, klend, kliquidity, utils, farms };
}

const fetchOk = async (_url: string | URL): Promise<Response> => {
  return new Response(
    JSON.stringify([{ name: 'Main Market', lendingMarket: ADDR_MARKET }]),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

beforeEach(() => _resetKaminoCachesForTests());

describe('createKaminoClient', () => {
  it('returns klend supply, kvault and clmm positions in a single happy path call', async () => {
    const sdk = mkSdkOverride({
      obligations: [{
        obligationAddress: { toString: () => ADDR_OBLIG },
        obligationTag: 0,
        deposits: new Map([['r1', obligPosition(MINT_SOL, 5, 1000)]]),
        borrows: new Map(),
        refreshedStats: { netAccountValue: D(1000), loanToValue: D(0), liquidationLtv: D(0) },
      }],
      vaultShares: new Map([
        [VAULT_ADDR, { unstakedShares: D(50), stakedShares: D(0), totalShares: D(50) }],
      ]),
      vaultStates: new Map([
        [VAULT_ADDR, { tokenMint: { toString: () => MINT_USDC }, sharesMint: { toString: () => SHARES_MINT }, exchangeRate: D(2) }],
      ]),
      clmmPositions: [{
        strategy: STRATEGY_ADDR,
        shareMint: SHARE_MINT_CLMM,
        sharesAmount: D(100),
        strategyDex: 0,
      }],
      clmmStrategies: new Map([
        [STRATEGY_ADDR, {
          tokenAMint: { toString: () => MINT_SOL },
          tokenBMint: { toString: () => MINT_USDC },
          tokenAMintDecimals: 9,
          tokenBMintDecimals: 6,
          sharesIssued: 1000n,
        }],
      ]),
      clmmShareData: new Map([
        [STRATEGY_ADDR, {
          balance: {
            tokenAAmounts: D(10),
            tokenBAmounts: D(2000),
            prices: {
              aPrice: D(150), bPrice: D(1),
              poolPrice: D(150), lowerPrice: D(100), upperPrice: D(200),
            },
          },
        }],
      ]),
      clmmRange: new Map([
        [STRATEGY_ADDR, { lowerPrice: D(100), upperPrice: D(200) }],
      ]),
    });

    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);

    const kinds = positions.map((p) => p.kind).sort();
    expect(kinds).toEqual(['clmm', 'klend_supply', 'kvault']);

    const supply = positions.find((p) => p.kind === 'klend_supply');
    expect(supply).toBeDefined();
    expect(supply!.protocol).toBe('kamino');
    expect(supply!.valueUsd).toBe(1000);
    if (supply!.kind !== 'klend_supply') throw new Error('narrow');
    expect(supply!.deposits[0]!.mint).toBe(MINT_SOL);
    expect(supply!.deposits[0]!.usd).toBe(1000);
    expect(supply!.borrows).toEqual([]);
    expect(supply!.tagLabel).toBe('Vanilla');
    expect(supply!.ltv).toBeNull();

    const vault = positions.find((p) => p.kind === 'kvault');
    if (!vault || vault.kind !== 'kvault') throw new Error('expected kvault');
    expect(vault.shares).toBe('50');
    expect(vault.underlyingMint).toBe(MINT_USDC);
    expect(vault.underlyingAmount).toBe('100');
    expect(vault.shareMint).toBe(SHARES_MINT);

    const clmm = positions.find((p) => p.kind === 'clmm');
    if (!clmm || clmm.kind !== 'clmm') throw new Error('expected clmm');
    expect(clmm.dex).toBe('ORCA');
    expect(clmm.tokenA.mint).toBe(MINT_SOL);
    expect(clmm.tokenB.mint).toBe(MINT_USDC);
    // user owns 100/1000 = 10% of strategy
    // tokenA = 10 * 0.1 = 1.0 → usd 1.0 * 150 = 150
    expect(clmm.tokenA.usd).toBeCloseTo(150);
    // tokenB = 2000 * 0.1 = 200 → usd 200 * 1 = 200
    expect(clmm.tokenB.usd).toBeCloseTo(200);
    expect(clmm.valueUsd).toBeCloseTo(350);
    expect(clmm.range).toEqual({ lower: 100, upper: 200, current: 150, inRange: true });
  });

  it('classifies a borrow obligation as klend_borrow with LTV and bookkeeps net negative for getNetUsd', async () => {
    const sdk = mkSdkOverride({
      obligations: [{
        obligationAddress: { toString: () => ADDR_OBLIG },
        obligationTag: 0,
        deposits: new Map([['r1', obligPosition(MINT_SOL, 10, 1500)]]),
        borrows: new Map([['r2', obligPosition(MINT_USDC, 500, 500)]]),
        refreshedStats: { netAccountValue: D(1000), loanToValue: D(0.33), liquidationLtv: D(0.85) },
      }],
    });
    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    expect(positions.length).toBe(1);
    const p = positions[0]!;
    expect(p.kind).toBe('klend_borrow');
    if (p.kind !== 'klend_borrow') throw new Error('narrow');
    expect(p.ltv).toBeCloseTo(0.33);
    expect(p.liquidationLtv).toBeCloseTo(0.85);
    expect(p.deposits[0]!.mint).toBe(MINT_SOL);
    expect(p.borrows[0]!.mint).toBe(MINT_USDC);
    expect(p.netAccountUsd).toBe(1000);

    const net = await client.getNetUsd(ADDR_OWNER);
    // borrow flips sign: -1000.
    expect(net).toBe(-1000);
  });

  it('continues to return klend and clmm positions when the kvault branch throws', async () => {
    const sdk = mkSdkOverride({
      obligations: [{
        obligationAddress: { toString: () => ADDR_OBLIG },
        obligationTag: 0,
        deposits: new Map([['r1', obligPosition(MINT_BONK, 1, 25)]]),
        borrows: new Map(),
        refreshedStats: { netAccountValue: D(25), loanToValue: D(0), liquidationLtv: D(0) },
      }],
      throwOnVaults: true,
      clmmPositions: [{
        strategy: STRATEGY_ADDR,
        shareMint: SHARE_MINT_CLMM,
        sharesAmount: D(10),
        strategyDex: 1,
      }],
      clmmStrategies: new Map([
        [STRATEGY_ADDR, {
          tokenAMint: { toString: () => MINT_SOL },
          tokenBMint: { toString: () => MINT_USDC },
          tokenAMintDecimals: 9,
          tokenBMintDecimals: 6,
          sharesIssued: 100n,
        }],
      ]),
      clmmShareData: new Map([
        [STRATEGY_ADDR, {
          balance: {
            tokenAAmounts: D(1), tokenBAmounts: D(100),
            prices: { aPrice: D(150), bPrice: D(1), poolPrice: D(150), lowerPrice: D(100), upperPrice: D(200) },
          },
        }],
      ]),
      clmmRange: new Map([[STRATEGY_ADDR, { lowerPrice: D(100), upperPrice: D(200) }]]),
    });

    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const kinds = positions.map((p) => p.kind).sort();
    expect(kinds).toContain('klend_supply');
    expect(kinds).toContain('clmm');
    expect(kinds).not.toContain('kvault');

    const clmm = positions.find((p) => p.kind === 'clmm');
    if (!clmm || clmm.kind !== 'clmm') throw new Error('expected clmm');
    expect(clmm.dex).toBe('RAYDIUM');
  });

  it('emits a farm_stake position for a standalone farm with non-zero KMNO stake and folds same-token rewards', async () => {
    // 10913.012 KMNO active stake, 12.5 KMNO pending rewards (same token)
    const activeScaled = '10913012182854146087903009132'; // = 10913.012182854146 × 10^18 × 10^6 / WAD…
    // Simpler: provide a value where scaleDownWads gives lamports and
    // lamportsToCollDecimal gives native. With our mock that's just
    // value / WAD / 10^decimals. We want native = 10913.012, so
    // value = 10913.012 × WAD × 10^6 ≈ 1.0913012e28.
    // The mock just does Number(...) / WAD / 10^decimals, so any string is fine
    // as long as it round-trips. Using the same BN-string from real chain.
    const sdk = mkSdkOverride({
      farmUserStates: [{
        key: { toString: () => USERSTATE_KMNO },
        userState: {
          farmState: { toString: () => FARM_KMNO },
          activeStakeScaled: { toString: () => activeScaled, isZero: () => false },
          pendingDepositStakeScaled: { toString: () => '0', isZero: () => true },
          rewardsIssuedUnclaimed: [
            { isZero: () => false, toString: () => '12500000' }, // 12.5 KMNO @ 6 decimals
            { isZero: () => true, toString: () => '0' },
          ],
        },
      }],
      farmStates: [{
        key: { toString: () => FARM_KMNO },
        farmState: {
          token: { mint: { toString: () => MINT_KMNO }, decimals: { toString: () => '6' } },
          rewardInfos: [
            { token: { mint: { toString: () => MINT_KMNO }, decimals: { toString: () => '6' } } },
            { token: { mint: { toString: () => SYS }, decimals: { toString: () => '0' } } },
          ],
          vaultId: { toString: () => SYS },
          strategyId: { toString: () => SYS },
          lockingDuration: { toString: () => '0' },
          lockingStartTimestamp: { toString: () => '0' },
        },
      }],
    });
    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const farms = positions.filter((p) => p.kind === 'farm_stake');
    expect(farms).toHaveLength(1);
    const farm = farms[0]!;
    if (farm.kind !== 'farm_stake') throw new Error('narrow');
    expect(farm.farmAddress).toBe(FARM_KMNO);
    expect(farm.userStateAddress).toBe(USERSTATE_KMNO);
    expect(farm.stakedMint).toBe(MINT_KMNO);
    expect(farm.stakedDecimals).toBe(6);
    // 10913.012... staked + 12.5 pending self-reward.
    const total = Number(farm.stakedAmount);
    expect(total).toBeGreaterThan(10913);
    expect(total).toBeLessThan(10926);
    expect(farm.selfRewards).not.toBeNull();
    expect(Number(farm.selfRewards)).toBeCloseTo(12.5);
    expect(farm.rewards).toHaveLength(1);
    expect(farm.rewards[0]!.mint).toBe(MINT_KMNO);
    expect(farm.lockEndsAt).toBeNull();
    // KMNO is not stable → valueUsd left at 0 for top-up.
    expect(farm.valueUsd).toBe(0);
  });

  it('drops auto-farms tied to a kvault and skips points-only farms with stakedMint = system', async () => {
    const sdk = mkSdkOverride({
      farmUserStates: [
        // KMNO standalone — should pass.
        {
          key: { toString: () => USERSTATE_KMNO },
          userState: {
            farmState: { toString: () => FARM_KMNO },
            activeStakeScaled: { toString: () => '1000000000000000000000000', isZero: () => false }, // 1 KMNO
            pendingDepositStakeScaled: { toString: () => '0', isZero: () => true },
            rewardsIssuedUnclaimed: [],
          },
        },
        // kvault auto-farm — vaultId set → must drop.
        {
          key: { toString: () => '11111111111111111111111111111112' },
          userState: {
            farmState: { toString: () => FARM_KVAULT_AUTO },
            activeStakeScaled: { toString: () => '5000000000000000000000', isZero: () => false },
            pendingDepositStakeScaled: { toString: () => '0', isZero: () => true },
            rewardsIssuedUnclaimed: [],
          },
        },
        // points-only — stakedMint = system → must drop.
        {
          key: { toString: () => '11111111111111111111111111111113' },
          userState: {
            farmState: { toString: () => FARM_POINTS },
            activeStakeScaled: { toString: () => '0', isZero: () => true },
            pendingDepositStakeScaled: { toString: () => '0', isZero: () => true },
            rewardsIssuedUnclaimed: [],
          },
        },
      ],
      farmStates: [
        {
          key: { toString: () => FARM_KMNO },
          farmState: {
            token: { mint: { toString: () => MINT_KMNO }, decimals: { toString: () => '6' } },
            rewardInfos: [],
            vaultId: { toString: () => SYS },
            strategyId: { toString: () => SYS },
            lockingDuration: { toString: () => '0' },
            lockingStartTimestamp: { toString: () => '0' },
          },
        },
        {
          key: { toString: () => FARM_KVAULT_AUTO },
          farmState: {
            token: { mint: { toString: () => '8AdtvdRN5s5CGrZEFx9E3ncrnjaUNo5K26uqv83NsGxr' }, decimals: { toString: () => '6' } },
            rewardInfos: [],
            vaultId: { toString: () => '67dqmR76uAbjX6e81A1ganKv3ou31WUMEdeWJkwVfeXy' },
            strategyId: { toString: () => SYS },
            lockingDuration: { toString: () => '0' },
            lockingStartTimestamp: { toString: () => '0' },
          },
        },
        {
          key: { toString: () => FARM_POINTS },
          farmState: {
            token: { mint: { toString: () => SYS }, decimals: { toString: () => '0' } },
            rewardInfos: [],
            vaultId: { toString: () => SYS },
            strategyId: { toString: () => SYS },
            lockingDuration: { toString: () => '0' },
            lockingStartTimestamp: { toString: () => '0' },
          },
        },
      ],
    });
    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const farms = positions.filter((p) => p.kind === 'farm_stake');
    expect(farms).toHaveLength(1);
    expect((farms[0] as { farmAddress: string }).farmAddress).toBe(FARM_KMNO);
  });

  it('continues to return klend / kvault / clmm when the farms branch throws', async () => {
    const sdk = mkSdkOverride({
      obligations: [{
        obligationAddress: { toString: () => ADDR_OBLIG },
        obligationTag: 0,
        deposits: new Map([['r1', obligPosition(MINT_SOL, 1, 100)]]),
        borrows: new Map(),
        refreshedStats: { netAccountValue: D(100), loanToValue: D(0), liquidationLtv: D(0) },
      }],
      throwOnFarms: true,
    });
    const client = createKaminoClient({ rpcUrl: 'http://stub', fetchImpl: fetchOk, sdkOverride: sdk });
    const positions = await client.getPositions(ADDR_OWNER);
    const kinds = positions.map((p) => p.kind);
    expect(kinds).toContain('klend_supply');
    expect(kinds).not.toContain('farm_stake');
  });

  it('caches getPositions per wallet for the configured TTL', async () => {
    let obligationCallCount = 0;
    const sdk = mkSdkOverride({});
    // Wrap getAllUserObligations to count invocations.
    const KaminoMarket = (sdk.klend as unknown as { KaminoMarket: { load: () => Promise<{ getAllUserObligations: () => Promise<unknown[]> }> } }).KaminoMarket;
    const origLoad = KaminoMarket.load;
    KaminoMarket.load = async () => {
      const m = await origLoad();
      const orig = m.getAllUserObligations;
      m.getAllUserObligations = async () => {
        obligationCallCount += 1;
        return orig();
      };
      return m;
    };

    const client = createKaminoClient({
      rpcUrl: 'http://stub',
      fetchImpl: fetchOk,
      sdkOverride: sdk,
      cacheTtlMs: 60_000,
    });
    await client.getPositions(ADDR_OWNER);
    await client.getPositions(ADDR_OWNER);
    expect(obligationCallCount).toBe(1);
  });
});
