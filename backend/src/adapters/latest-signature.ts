/**
 * Latest on-chain signature for a wallet, via Solana JSON-RPC
 * `getSignaturesForAddress(address, { limit: 1 })` — the cheapest possible
 * "what is the newest thing on this wallet?" probe (one signature, no
 * transaction bodies).
 *
 * We return the signature *string*, not its blockTime: the freshness check
 * compares it against the signatures we've already ingested. Comparing
 * blockTime was subtly wrong — a tip signature that normalizes to zero
 * transfer rows (vote/compute-only, fee-payer-only, dropped legs) has a
 * blockTime that MAX(transfers.block_time) can never reach, so a blockTime
 * comparison would flag the wallet stale forever. A signature-set membership
 * test doesn't have that failure mode.
 *
 * Known blind spot: root-address signatures miss SPL transfers that only
 * touch the wallet's ATAs (same limitation the two-path sync exists for).
 * Acceptable for a freshness *hint* — any transaction the user signs pays
 * its fee from the root account and shows up here.
 */
import { withFetchTimeout } from '../lib/fetch-timeout.js';
import { BoundedMap } from '../lib/bounded-map.js';

const FETCH_TIMEOUT_MS = 15_000;
const TTL_MS = 60_000;

interface CachedEntry { signature: string | null; ts: number }
// Keyed by wallet address; TTL-checked on read, bounded like the other
// per-address adapter caches.
const cache = new BoundedMap<string, CachedEntry>(5000);

export interface LatestSignatureOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface RpcSignatureInfo { signature?: string }
interface RpcResponse { result?: RpcSignatureInfo[]; error?: { message?: string } }

/**
 * The newest signature string on the address, or null when the address has
 * no history / RPC failed (callers must treat null as "unknown", never as
 * "stale").
 */
export async function getLatestOnchainSignature(
  address: string,
  opts: LatestSignatureOptions = {},
): Promise<string | null> {
  const now = opts.now ?? Date.now;
  const t = now();
  const hit = cache.get(address);
  if (hit && t - hit.ts < TTL_MS) return hit.signature;

  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const rpcUrl = opts.rpcUrl ?? `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, FETCH_TIMEOUT_MS);

  let signature: string | null = null;
  try {
    const res = await f(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSignaturesForAddress',
        params: [address, { limit: 1 }],
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as RpcResponse;
    signature = json.result?.[0]?.signature ?? null;
  } catch {
    return null;
  }

  cache.set(address, { signature, ts: t });
  return signature;
}

/** Internal: tests reset the in-memory cache between cases. */
export function _resetLatestSignatureCacheForTests(): void {
  cache.clear();
}
