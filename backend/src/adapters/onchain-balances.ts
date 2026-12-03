/**
 * On-chain balances via Solana JSON-RPC (Helius-hosted).
 *
 * Used by the Dashboard to anchor historical reconstruction on the real
 * current balance — so the last chart point always matches what the user
 * sees in their wallet, regardless of sync depth or normalisation gaps.
 *
 * Returns balances keyed by mint, in *native units* (e.g. SOL, USDC),
 * matching the `transfers.amount` column in the DB. Native SOL uses the
 * 43-char `SOL_MINT_NORMALIZED` marker — same as our normalized transfers.
 */
import { SOL_MINT_NORMALIZED } from './helius-types.js';
import { withFetchTimeout } from '../lib/fetch-timeout.js';
import { BoundedMap } from '../lib/bounded-map.js';

// Hard per-request timeout — a hung RPC socket must not stall the caller.
const ONCHAIN_FETCH_TIMEOUT_MS = 30_000;

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TTL_MS = 30_000;

interface CachedEntry { balances: Map<string, number>; ts: number }
// Bounded: keyed by wallet address, grows with distinct addresses across all
// users over the process lifetime; TTL-checked on read but never swept. (DASH-005)
const cache = new BoundedMap<string, CachedEntry>(5000);

export interface OnchainBalancesOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface RpcResponse<T> { result?: T; error?: { message?: string } }

interface GetBalanceResult { value: number }

interface ParsedTokenAccount {
  account: {
    data: {
      parsed: {
        info: {
          mint: string;
          tokenAmount: { uiAmount: number | null; decimals: number; amount: string };
        };
      };
    };
  };
}
interface GetTokenAccountsResult { value: ParsedTokenAccount[] }

async function rpc<T>(
  url: string,
  method: string,
  params: unknown[],
  f: typeof fetch,
): Promise<T | null> {
  try {
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as RpcResponse<T>;
    return json.result ?? null;
  } catch {
    return null;
  }
}

/**
 * Fetch the current on-chain balances for a single wallet address.
 *
 * Returns a Map keyed by mint (using SOL_MINT_NORMALIZED for native SOL),
 * value = native units (e.g. 12.345 SOL, 100.0 USDC). By default mints
 * with 0 balance are NOT included; pass `includeZero: true` to get
 * explicit zero entries for ATAs that exist but are empty — useful when
 * the caller needs to *override* a stale ledger reconstruction with the
 * authoritative on-chain value (Portfolio drift fix). Failures
 * (network, RPC error) yield an empty Map.
 *
 * Cached per address for 30s. The cache key includes the includeZero
 * flag so the two views don't pollute each other.
 */
export async function getWalletBalances(
  address: string,
  opts: OnchainBalancesOptions & { includeZero?: boolean } = {},
): Promise<Map<string, number> | null> {
  const includeZero = opts.includeZero === true;
  const now = opts.now ?? Date.now;
  const t = now();
  const cacheKey = includeZero ? `${address}|z` : address;
  const hit = cache.get(cacheKey);
  if (hit && t - hit.ts < TTL_MS) return hit.balances;

  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const rpcUrl =
    opts.rpcUrl ??
    `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, ONCHAIN_FETCH_TIMEOUT_MS);

  const balances = new Map<string, number>();

  // Native SOL (lamports → SOL). RPC failure here returns null so the
  // caller can distinguish "wallet really empty" from "we have no idea".
  const lamports = await rpc<GetBalanceResult>(rpcUrl, 'getBalance', [address], f);
  if (lamports === null) return null;
  if (lamports?.value !== undefined) {
    const sol = lamports.value / 1e9;
    if (sol > 0 || includeZero) balances.set(SOL_MINT_NORMALIZED, sol);
  }

  // SPL Token + Token-2022 accounts. Sum across multiple ATAs for the same mint.
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const result = await rpc<GetTokenAccountsResult>(
      rpcUrl,
      'getTokenAccountsByOwner',
      [address, { programId }, { encoding: 'jsonParsed' }],
      f,
    );
    if (result === null) return null;
    if (!result?.value) continue;
    for (const acc of result.value) {
      const info = acc.account.data.parsed.info;
      const ui = info.tokenAmount.uiAmount ?? 0;
      if (ui === 0 && !includeZero) continue;
      balances.set(info.mint, (balances.get(info.mint) ?? 0) + ui);
    }
  }

  cache.set(cacheKey, { balances, ts: t });
  return balances;
}

export interface RichBalanceEntry {
  /** UI units (decimals already applied). */
  units: number;
  /** SPL decimals as reported by getTokenAccountsByOwner. 9 for native SOL. */
  decimals: number;
}

const richCache = new BoundedMap<string, { balances: Map<string, RichBalanceEntry>; ts: number }>(5000);

/**
 * Same as `getWalletBalances` but the value also carries `decimals` for
 * each mint — needed by the Helius `/balances` fallback path in
 * dashboard.getHoldings when the Wallet API is WAF-blocked (e.g., shared
 * Hetzner IP on Cloudflare's blocklist). Native SOL is included with
 * decimals=9.
 *
 * Same TTL (30s) and silent-failure semantics as the plain variant.
 * Returns null if any RPC call fails so callers can distinguish "wallet
 * really empty" from "we have no idea".
 */
export async function getWalletAtasRich(
  address: string,
  opts: OnchainBalancesOptions = {},
): Promise<Map<string, RichBalanceEntry> | null> {
  const now = opts.now ?? Date.now;
  const t = now();
  const hit = richCache.get(address);
  if (hit && t - hit.ts < TTL_MS) return hit.balances;

  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const rpcUrl =
    opts.rpcUrl ?? `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, ONCHAIN_FETCH_TIMEOUT_MS);

  const balances = new Map<string, RichBalanceEntry>();

  const lamports = await rpc<GetBalanceResult>(rpcUrl, 'getBalance', [address], f);
  if (lamports === null) return null;
  if (lamports?.value !== undefined) {
    const sol = lamports.value / 1e9;
    if (sol > 0) balances.set(SOL_MINT_NORMALIZED, { units: sol, decimals: 9 });
  }

  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const result = await rpc<GetTokenAccountsResult>(
      rpcUrl,
      'getTokenAccountsByOwner',
      [address, { programId }, { encoding: 'jsonParsed' }],
      f,
    );
    if (result === null) return null;
    if (!result?.value) continue;
    for (const acc of result.value) {
      const info = acc.account.data.parsed.info;
      const ui = info.tokenAmount.uiAmount ?? 0;
      if (ui === 0) continue;
      const prev = balances.get(info.mint);
      balances.set(info.mint, {
        units: (prev?.units ?? 0) + ui,
        decimals: info.tokenAmount.decimals,
      });
    }
  }

  richCache.set(address, { balances, ts: t });
  return balances;
}

/** Internal: tests reset the in-memory cache between cases. */
export function _resetOnchainBalanceCacheForTests(): void {
  cache.clear();
  richCache.clear();
}
