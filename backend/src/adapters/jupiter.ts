/**
 * Jupiter positions adapter — discovers a wallet's Jupiter Perpetuals
 * positions, open Limit Orders (program v2), and active DCA accounts.
 *
 * Live-only: no DB, no caching across requests beyond a short in-memory
 * TTL. The DCA SDK pulls in @coral-xyz/anchor at import time; the limit-order
 * SDK (v2) is a thin functional wrapper. Both are loaded lazily on first
 * call so backend startup pays nothing when the request path doesn't hit
 * Jupiter.
 *
 * Each branch (perps / limit_order / dca) is fetched in parallel via
 * `Promise.allSettled` — a single failure only drops its own branch.
 *
 * Out of scope for v1:
 *   - Value Averaging (VA): same on-chain shape as DCA but no maintained
 *     public SDK with a per-user discovery method. Skip until needed.
 *   - Jupiter Lend / Earn: newer surface, no v1 SDK shape we trust;
 *     defer until volume justifies it.
 *   - JLP: a regular SPL token. Helius `/balances` enrichment already
 *     surfaces it as a normal Holdings row; no need for a special branch.
 *   - Perp collateral folding: collateral is JLP held by the user. Helius
 *     `/balances` reports it; folding here would double-count. We surface
 *     `collateralUsd` and `pnlUsd` as informational metadata only.
 */
import { createRequire } from 'node:module';
import type {
  JupiterPosition,
  JupiterPerpPosition,
  JupiterLimitOrderPosition,
  JupiterDcaPosition,
} from './jupiter-types.js';
import { USD_STABLE_MINTS } from './prices.js';
import { BoundedMap } from '../lib/bounded-map.js';

// Anchor's BN re-export uses Object.defineProperty interop; same trick as
// the Meteora adapter — fall back to createRequire for the CJS bundles
// where ESM named-import detection misses dynamic exports.
const requireFromHere = createRequire(import.meta.url);

export interface JupiterClient {
  getPositions(owner: string): Promise<JupiterPosition[]>;
  /** Sum of `valueUsd` across all positions. Perp longs contribute +sizeUsd
   *  and shorts contribute −sizeUsd, so a long+short hedge nets to roughly
   *  zero (the hedger's net delta exposure). Limit-order / DCA positions
   *  always net positive (locked input balance). */
  getNetUsd(owner: string): Promise<number>;
}

export interface JupiterClientOptions {
  rpcUrl: string;
  /** Test seam — replaces the Jupiter Perps HTTP fetch. Default: global fetch. */
  fetchImpl?: typeof fetch;
  /** Override the perps API. Default: https://perps-api.jup.ag/v1/positions */
  perpsApi?: string;
  /** Disable just the perps branch (limit_order + dca still run). Default
   *  true. The perps API is public + unauthenticated; this knob exists so we
   *  can surgically cut it off on rate-limit incidents without losing
   *  on-chain branches. Wired from env JUPITER_PERPS_ENABLED in
   *  services/dashboard.makeDefaultJupiterClient. */
  perpsEnabled?: boolean;
  /** Per-wallet TTL for getPositions results, in ms. Default 60s. */
  cacheTtlMs?: number;
  /** Test seam — inject a pre-built SDK module surface. When provided, the
   *  factory skips the dynamic imports entirely. */
  sdkOverride?: JupiterSdkModules;
}

// ─── SDK runtime shapes ────────────────────────────────────────────────────

interface BNLike { toString(): string }

type Web3Module = typeof import('@solana/web3.js');
type AnyConnection = import('@solana/web3.js').Connection;
type AnyPubkey = import('@solana/web3.js').PublicKey;

// ── Limit Order V2 ──
interface LimitOrderAccount {
  maker: AnyPubkey;
  inputMint: AnyPubkey;
  outputMint: AnyPubkey;
  /** Original making amount (target sell). u64 BN. */
  oriMakingAmount: BNLike;
  /** Original taking amount (target buy). u64 BN. */
  oriTakingAmount: BNLike;
  /** Remaining making amount (escrowed input still in PDA). u64 BN. */
  makingAmount: BNLike;
  /** Remaining taking amount. u64 BN. */
  takingAmount: BNLike;
  expiredAt: BNLike | null;
}
interface LimitOrderProgramAccount {
  publicKey: AnyPubkey;
  account: LimitOrderAccount;
}
interface LimitOrderModule {
  /** Backed by `connection.getProgramAccounts` with the v2 program PDA;
   *  decodes each account into `{ publicKey, account: Order }`. */
  getAllOpenOrders(
    filters: unknown[],
    connection: AnyConnection,
  ): Promise<LimitOrderProgramAccount[]>;
  ownerFilter(publicKey: AnyPubkey): unknown;
}

// ── DCA ──
//
// `DCA.getCurrentByUser(user)` returns ProgramAccount<DcaAccount>[] where
// DcaAccount carries the user's deposited / used / withdrawn input balance
// plus cycle metadata. Unspent balance = inDeposited − inUsed − inWithdrawn.
interface DcaAccount {
  user: AnyPubkey;
  inputMint: AnyPubkey;
  outputMint: AnyPubkey;
  idx: BNLike;
  nextCycleAt: BNLike;
  inDeposited: BNLike;
  inWithdrawn: BNLike;
  outWithdrawn: BNLike;
  inUsed: BNLike;
  outReceived: BNLike;
  inAmountPerCycle: BNLike;
  cycleFrequency: BNLike;
  nextCycleAmountLeft: BNLike;
  createdAt: BNLike;
}
interface DcaProgramAccount {
  publicKey: AnyPubkey;
  account: DcaAccount;
}
interface DcaInstance {
  getCurrentByUser(user: AnyPubkey): Promise<DcaProgramAccount[]>;
}
interface DcaCtor {
  new (connection: AnyConnection): DcaInstance;
}

// ── Perps API ──
//
// `https://perps-api.jup.ag/v1/positions?walletAddress=<addr>` returns
// { dataList: PerpsApiPosition[], count }. We model the fields we actually
// fold; extras (TP/SL etc.) are dropped on the floor.
//
// Field semantics from observation + docs:
//   - sizeUsd:      notional in USD (open-price × tokens).
//   - collateralUsd: collateral backing the position (USD).
//   - pnlAfterFeesUsd / unrealizedPnlAfterFeesUsd: unrealised PnL net of
//     fees. Field names have shifted across endpoint versions; we pick the
//     first numeric-valued one we recognise.
//   - side: 'long' | 'short'.
//   - marketMint / mintAddress: the side mint (SOL/BTC/ETH).
//   - positionPubkey: stable on-chain account.
export interface JupiterPerpsApiPosition {
  positionPubkey?: string;
  positionAccountAddress?: string;
  marketMint?: string;
  marketMintAddress?: string;
  mintAddress?: string;
  side?: 'long' | 'short' | string;
  sizeUsd?: string | number;
  size?: string | number;
  collateralUsd?: string | number;
  collateral?: string | number;
  pnlUsd?: string | number;
  pnlAfterFeesUsd?: string | number;
  unrealizedPnlAfterFeesUsd?: string | number;
  liquidationPrice?: string | number | null;
  openPrice?: string | number | null;
  averagePrice?: string | number | null;
  leverage?: string | number | null;
}
export interface JupiterPerpsApiResponse {
  dataList?: JupiterPerpsApiPosition[];
  count?: number;
}

export interface JupiterSdkModules {
  web3: Web3Module;
  /** require('@jup-ag/limit-order-sdk-v2') — the namespace export. */
  limit: LimitOrderModule;
  /** require('@jup-ag/dca-sdk').DCA — the constructor. */
  dca: { DCA: DcaCtor };
}

// ─── Lazy SDK loading ──────────────────────────────────────────────────────

let sdkPromise: Promise<JupiterSdkModules> | null = null;

async function loadSdk(): Promise<JupiterSdkModules> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    const web3 = requireFromHere('@solana/web3.js') as Web3Module;
    const limit = requireFromHere('@jup-ag/limit-order-sdk-v2') as LimitOrderModule;
    const dca = requireFromHere('@jup-ag/dca-sdk') as { DCA: DcaCtor };
    return { web3, limit, dca };
  })();
  return sdkPromise;
}

// ─── Per-wallet result cache ───────────────────────────────────────────────

interface CachedResult { positions: JupiterPosition[]; ts: number }
const resultCache = new BoundedMap<string, CachedResult>(5000); // address-keyed; bound residency (DASH-005)
// In-flight de-dup: collapse concurrent cold-cache misses for one wallet into a
// single fetch instead of stampeding the perps API + paid RPC.
const inflightPositions = new Map<string, Promise<JupiterPosition[]>>();

// ─── Helpers ───────────────────────────────────────────────────────────────

const DEFAULT_PERPS_API = 'https://perps-api.jup.ag/v1/positions';

/**
 * Native units = lamports / 10^decimals. Returns a JS string to keep
 * precision. Mirrors the Meteora helper so behaviour is consistent.
 */
function lamportsToNative(lamports: BNLike, decimals: number): string {
  const s = lamports.toString();
  if (decimals === 0) return s;
  const negative = s.startsWith('-');
  const digits = negative ? s.slice(1) : s;
  if (digits.length <= decimals) {
    const padded = digits.padStart(decimals + 1, '0');
    const whole = padded.slice(0, padded.length - decimals);
    const frac = padded.slice(padded.length - decimals).replace(/0+$/, '');
    return (negative ? '-' : '') + (frac.length === 0 ? whole : `${whole}.${frac}`);
  }
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return (negative ? '-' : '') + (frac.length === 0 ? whole : `${whole}.${frac}`);
}

/**
 * Read the `decimals` byte from each SPL Mint account. Token-2022 shares
 * the same first-44-byte layout as legacy SPL.
 */
async function fetchMintDecimals(
  connection: AnyConnection,
  web3: Web3Module,
  mints: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (mints.length === 0) return out;
  const CHUNK = 100;
  for (let i = 0; i < mints.length; i += CHUNK) {
    const slice = mints.slice(i, i + CHUNK);
    let infos: Array<{ data: Buffer | Uint8Array } | null>;
    try {
      const pks = slice.map((m) => new web3.PublicKey(m));
      infos = (await connection.getMultipleAccountsInfo(pks)) as Array<
        { data: Buffer | Uint8Array } | null
      >;
    } catch (err) {
      console.warn('[jupiter] getMultipleAccountsInfo for mint decimals failed:', err);
      continue;
    }
    for (let j = 0; j < slice.length; j++) {
      const info = infos[j];
      const mint = slice[j];
      if (!info || !mint) continue;
      const data = info.data as Uint8Array;
      if (data.length > 44) {
        const dec = data[44];
        if (typeof dec === 'number') out.set(mint, dec);
      }
    }
  }
  return out;
}

function asNumber(x: string | number | null | undefined): number {
  if (x === null || x === undefined) return 0;
  const n = typeof x === 'number' ? x : Number(x);
  return Number.isFinite(n) ? n : 0;
}

// ─── Limit Orders V2 ───────────────────────────────────────────────────────

interface LimitCtx { connection: AnyConnection; sdk: JupiterSdkModules }

async function fetchLimitOrders(
  owner: string,
  ctx: LimitCtx,
  fetchedAt: string,
): Promise<JupiterLimitOrderPosition[]> {
  const { web3, limit } = ctx.sdk;
  const ownerPk = new web3.PublicKey(owner);

  // SDK helper builds the memcmp filter at the right offset for the v2
  // Order account (8-byte discriminator + maker pubkey).
  const filter = limit.ownerFilter(ownerPk);
  let raw: LimitOrderProgramAccount[];
  try {
    raw = await limit.getAllOpenOrders([filter], ctx.connection);
  } catch (err) {
    console.warn('[jupiter] limit_order getAllOpenOrders failed:', err);
    return [];
  }
  if (raw.length === 0) return [];

  // Resolve decimals for every input + output mint in one batched RPC.
  const mints = new Set<string>();
  for (const o of raw) {
    mints.add(o.account.inputMint.toString());
    mints.add(o.account.outputMint.toString());
  }
  const decimalsByMint = await fetchMintDecimals(ctx.connection, web3, [...mints]);

  const out: JupiterLimitOrderPosition[] = [];
  for (const o of raw) {
    const inputMint = o.account.inputMint.toString();
    const outputMint = o.account.outputMint.toString();
    const inputDecimals = decimalsByMint.get(inputMint) ?? 0;
    const outputDecimals = decimalsByMint.get(outputMint) ?? 0;

    const inputNative = lamportsToNative(o.account.makingAmount, inputDecimals);
    const outputNative = lamportsToNative(o.account.takingAmount, outputDecimals);
    const inputN = Number(inputNative);
    const outputN = Number(outputNative);
    if (inputN <= 0) continue;

    // Pin USD when input mint is a known stable; otherwise leave at 0 and
    // dashboard tops up via DefiLlama (mirrors Meteora behaviour).
    const valueUsd = USD_STABLE_MINTS.has(inputMint) ? inputN : 0;

    const limitPrice = inputN > 0 ? outputN / inputN : null;
    const expiredAtRaw = o.account.expiredAt;
    let expiredAt: number | null = null;
    if (expiredAtRaw) {
      const n = Number(expiredAtRaw.toString());
      if (Number.isFinite(n) && n > 0) expiredAt = n;
    }

    const orderAddr = o.publicKey.toString();
    out.push({
      kind: 'limit_order',
      positionId: `jup_limit:${orderAddr}`,
      ownerAddress: owner,
      valueUsd,
      protocol: 'jupiter',
      fetchedAt,
      orderAddress: orderAddr,
      inputMint,
      inputDecimals,
      outputMint,
      outputDecimals,
      inputAmount: inputNative,
      outputAmount: outputNative,
      limitPrice,
      expiredAt,
    });
  }
  return out;
}

// ─── DCA ───────────────────────────────────────────────────────────────────

interface DcaCtx { connection: AnyConnection; sdk: JupiterSdkModules }

async function fetchDcaPositions(
  owner: string,
  ctx: DcaCtx,
  fetchedAt: string,
): Promise<JupiterDcaPosition[]> {
  const { web3, dca } = ctx.sdk;
  const ownerPk = new web3.PublicKey(owner);
  const client = new dca.DCA(ctx.connection);
  let raw: DcaProgramAccount[];
  try {
    raw = await client.getCurrentByUser(ownerPk);
  } catch (err) {
    console.warn('[jupiter] dca getCurrentByUser failed:', err);
    return [];
  }
  if (raw.length === 0) return [];

  const mints = new Set<string>();
  for (const d of raw) {
    mints.add(d.account.inputMint.toString());
    mints.add(d.account.outputMint.toString());
  }
  const decimalsByMint = await fetchMintDecimals(ctx.connection, web3, [...mints]);

  const out: JupiterDcaPosition[] = [];
  for (const d of raw) {
    const inputMint = d.account.inputMint.toString();
    const outputMint = d.account.outputMint.toString();
    const inputDecimals = decimalsByMint.get(inputMint) ?? 0;
    const outputDecimals = decimalsByMint.get(outputMint) ?? 0;

    // Locked input = deposited − used − withdrawn. All u64 BNs; do the
    // arithmetic in BigInt to stay precision-safe.
    const inDep = BigInt(d.account.inDeposited.toString());
    const inUsed = BigInt(d.account.inUsed.toString());
    const inWithdrawn = BigInt(d.account.inWithdrawn.toString());
    let locked = inDep - inUsed - inWithdrawn;
    if (locked < 0n) locked = 0n;
    if (locked === 0n) continue;

    const inputNative = lamportsToNative({ toString: () => locked.toString() }, inputDecimals);
    const outputReceivedNative = lamportsToNative(d.account.outReceived, outputDecimals);
    const inAmountPerCycleNative = lamportsToNative(d.account.inAmountPerCycle, inputDecimals);

    const cycleFrequencySeconds = Number(d.account.cycleFrequency.toString());
    const nextCycleRaw = Number(d.account.nextCycleAt.toString());
    const nextCycleAt = Number.isFinite(nextCycleRaw) && nextCycleRaw > 0 ? nextCycleRaw : null;
    const createdAtRaw = Number(d.account.createdAt.toString());
    const createdAt = Number.isFinite(createdAtRaw) && createdAtRaw > 0 ? createdAtRaw : null;

    const inputN = Number(inputNative);
    const valueUsd = USD_STABLE_MINTS.has(inputMint) ? inputN : 0;

    const dcaAddr = d.publicKey.toString();
    out.push({
      kind: 'dca',
      positionId: `jup_dca:${dcaAddr}`,
      ownerAddress: owner,
      valueUsd,
      protocol: 'jupiter',
      fetchedAt,
      dcaAddress: dcaAddr,
      inputMint,
      inputDecimals,
      outputMint,
      outputDecimals,
      inputAmount: inputNative,
      outputReceived: outputReceivedNative,
      inAmountPerCycle: inAmountPerCycleNative,
      cycleFrequencySeconds,
      nextCycleAt,
      createdAt,
    });
  }
  return out;
}

// ─── Perpetuals ────────────────────────────────────────────────────────────
//
// TODO v2: surface TP/SL requests. The Perps API supports
// `?showTpslRequests=true` which adds a separate `tpslRequests` array per
// position with its own shape (triggerPrice, sizeUsdDelta, side). Folding it
// into the position row needs a UI column decision (which trigger to show
// when there are stacked TPs, formatting vs base-currency, etc.) — defer.

interface PerpsCtx { fetchImpl: typeof fetch; perpsApi: string }

async function fetchPerpPositions(
  owner: string,
  ctx: PerpsCtx,
  fetchedAt: string,
): Promise<JupiterPerpPosition[]> {
  const url = new URL(ctx.perpsApi);
  url.searchParams.set('walletAddress', owner);
  let json: JupiterPerpsApiResponse;
  try {
    const res = await ctx.fetchImpl(url.toString());
    if (!res.ok) {
      console.warn(`[jupiter] perps API ${res.status}`);
      return [];
    }
    json = (await res.json()) as JupiterPerpsApiResponse;
  } catch (err) {
    console.warn('[jupiter] perps API fetch failed:', err);
    return [];
  }
  const list = json.dataList ?? [];
  if (list.length === 0) return [];

  const out: JupiterPerpPosition[] = [];
  for (const p of list) {
    const sideStr = (p.side ?? 'long').toString().toLowerCase();
    const side: 'long' | 'short' = sideStr === 'short' ? 'short' : 'long';
    const sideMint = (p.marketMint ?? p.marketMintAddress ?? p.mintAddress ?? '').toString();
    const positionAddress =
      (p.positionPubkey ?? p.positionAccountAddress ?? '').toString();
    if (!sideMint || !positionAddress) continue;

    const sizeUsd = asNumber(p.sizeUsd ?? p.size);
    if (sizeUsd <= 0) continue;
    const collateralUsd = asNumber(p.collateralUsd ?? p.collateral);
    const pnlUsd = asNumber(p.pnlUsd ?? p.pnlAfterFeesUsd ?? p.unrealizedPnlAfterFeesUsd);
    const liquidationPrice = p.liquidationPrice !== null && p.liquidationPrice !== undefined
      ? asNumber(p.liquidationPrice)
      : null;
    const openPrice = p.openPrice !== null && p.openPrice !== undefined
      ? asNumber(p.openPrice)
      : (p.averagePrice !== null && p.averagePrice !== undefined ? asNumber(p.averagePrice) : null);
    const leverage = collateralUsd > 0 ? sizeUsd / collateralUsd : null;

    // Sign convention: long = +sizeUsd, short = −sizeUsd. getNetUsd then
    // cleanly nets a long+short hedge to zero. Collateral (JLP) is held in
    // the user's wallet and shows up via Helius `/balances`; we do NOT
    // fold it here to avoid double-counting.
    const valueUsd = side === 'long' ? sizeUsd : -sizeUsd;

    out.push({
      kind: side === 'long' ? 'perp_long' : 'perp_short',
      positionId: `jup_perp:${positionAddress}`,
      ownerAddress: owner,
      valueUsd,
      protocol: 'jupiter',
      fetchedAt,
      positionAddress,
      sideMint,
      side,
      sizeUsd,
      collateralUsd,
      pnlUsd,
      leverage,
      liquidationPrice,
      openPrice,
    });
  }
  return out;
}

// ─── Factory ───────────────────────────────────────────────────────────────

export function createJupiterClient(opts: JupiterClientOptions): JupiterClient {
  if (!opts.rpcUrl) throw new Error('createJupiterClient: rpcUrl is required');
  const ttl = opts.cacheTtlMs ?? 60_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const perpsApi = opts.perpsApi ?? DEFAULT_PERPS_API;
  const perpsEnabled = opts.perpsEnabled ?? true;

  async function getSdk(): Promise<JupiterSdkModules> {
    return opts.sdkOverride ?? loadSdk();
  }

  async function getPositions(owner: string): Promise<JupiterPosition[]> {
    const t = Date.now();
    const cached = resultCache.get(owner);
    if (cached && t - cached.ts < ttl) return cached.positions;

    const pending = inflightPositions.get(owner);
    if (pending) return pending;
    const p = fetchPositions(owner).finally(() => inflightPositions.delete(owner));
    inflightPositions.set(owner, p);
    return p;
  }

  async function fetchPositions(owner: string): Promise<JupiterPosition[]> {
    const t = Date.now();
    const sdk = await getSdk();
    // 'confirmed' so the on-chain branches reflect already-finalised state.
    const connection = new sdk.web3.Connection(opts.rpcUrl, 'confirmed');
    const fetchedAt = new Date().toISOString();

    const [perpRes, limitRes, dcaRes] = await Promise.allSettled([
      perpsEnabled
        ? fetchPerpPositions(owner, { fetchImpl, perpsApi }, fetchedAt)
        : Promise.resolve([] as JupiterPerpPosition[]),
      fetchLimitOrders(owner, { connection, sdk }, fetchedAt),
      fetchDcaPositions(owner, { connection, sdk }, fetchedAt),
    ]);

    const positions: JupiterPosition[] = [];
    if (perpRes.status === 'fulfilled') positions.push(...perpRes.value);
    else console.warn('[jupiter] perps branch failed:', perpRes.reason);
    if (limitRes.status === 'fulfilled') positions.push(...limitRes.value);
    else console.warn('[jupiter] limit_order branch failed:', limitRes.reason);
    if (dcaRes.status === 'fulfilled') positions.push(...dcaRes.value);
    else console.warn('[jupiter] dca branch failed:', dcaRes.reason);

    // Sort by absolute USD descending so the largest exposure (long perp,
    // big DCA, etc) is most prominent — `valueUsd` may be negative for
    // shorts so we sort by magnitude.
    positions.sort((a, b) => Math.abs(b.valueUsd) - Math.abs(a.valueUsd));
    resultCache.set(owner, { positions, ts: t });
    return positions;
  }

  async function getNetUsd(owner: string): Promise<number> {
    const positions = await getPositions(owner);
    return positions.reduce((s, p) => s + p.valueUsd, 0);
  }

  return { getPositions, getNetUsd };
}

/** Test helper: drop every memoised cache so adapters are deterministic. */
export function _resetJupiterCachesForTests(): void {
  resultCache.clear();
  inflightPositions.clear();
  sdkPromise = null;
}
