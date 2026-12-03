/**
 * Address identity resolution via Helius /v1/wallet/batch-identity.
 *
 * Used to surface friendly names ("Coinbase 5", "Jupiter v6", "vlad.sol")
 * next to raw counterparty addresses across the app. Identities don't
 * change often — we cache aggressively (24h per address) and only batch
 * the addresses we don't have yet.
 *
 * On any failure (RPC error, no API key, address not in catalog) the
 * resolver falls through silently with no entry — callers must keep
 * working when an address is unknown.
 */
import { createHeliusClient, type HeliusIdentity } from '../adapters/helius.js';
import { BoundedMap } from '../lib/bounded-map.js';

export interface IdentityRecord {
  address: string;
  name: string | null;
  category: string | null;
  domainNames: string[];
  /** Helius's classification, e.g. "exchange", "protocol", "unknown". */
  type: string;
}

const TTL_MS = 24 * 60 * 60 * 1000; // 24h
// Bounded so a flood of distinct counterparty addresses can't grow the cache
// without limit before the 24h TTL reclaims entries. ~50k addresses ≈ a few MB.
const MAX_ENTRIES = 50_000;
const cache = new BoundedMap<string, { record: IdentityRecord | null; ts: number }>(MAX_ENTRIES);

export interface ResolveOptions {
  /** Test seam — when provided, replaces the live Helius batch call. */
  fetchBatch?: (addresses: string[]) => Promise<HeliusIdentity[]>;
  now?: () => number;
}

function toRecord(it: HeliusIdentity): IdentityRecord {
  return {
    address: it.address,
    name: it.name ?? null,
    category: it.category ?? null,
    domainNames: it.domainNames ?? [],
    type: it.type ?? 'unknown',
  };
}

/**
 * Resolve a set of addresses to identity records. Cache hits are
 * returned synchronously (well, via the same Promise resolution). Misses
 * are batched — at most 100 addresses per Helius call (their endpoint
 * limit). Records for unknown-to-Helius addresses are still cached so
 * we don't re-query them.
 */
export async function resolveIdentities(
  addresses: readonly string[],
  opts: ResolveOptions = {},
): Promise<Map<string, IdentityRecord>> {
  const now = opts.now ?? Date.now;
  const t = now();
  const result = new Map<string, IdentityRecord>();
  const toFetch: string[] = [];

  for (const a of new Set(addresses)) {
    const hit = cache.get(a);
    if (hit && t - hit.ts < TTL_MS) {
      if (hit.record) result.set(a, hit.record);
    } else {
      toFetch.push(a);
    }
  }

  if (toFetch.length === 0) return result;

  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const walletProxyUrl = process.env['HELIUS_WALLET_PROXY_URL'] || undefined;
  const fetcher =
    opts.fetchBatch ??
    (apiKey
      ? async (xs: string[]) =>
          createHeliusClient({ apiKey, ...(walletProxyUrl ? { walletProxyUrl } : {}) }).getBatchIdentity(xs)
      : async () => []);

  const CHUNK = 100;
  for (let i = 0; i < toFetch.length; i += CHUNK) {
    const slice = toFetch.slice(i, i + CHUNK);
    let identities: HeliusIdentity[];
    try {
      identities = await fetcher(slice);
    } catch {
      identities = [];
    }
    const seen = new Set<string>();
    for (const it of identities) {
      const rec = toRecord(it);
      // Only keep records that actually carry useful info (name, domains,
      // or a non-"unknown" type). Pure {address, type:"unknown"} is
      // cached as null so callers don't get noise.
      const useful =
        rec.name !== null || rec.domainNames.length > 0 || (rec.type && rec.type !== 'unknown');
      cache.set(it.address, { record: useful ? rec : null, ts: t });
      seen.add(it.address);
      if (useful) result.set(it.address, rec);
    }
    // Addresses requested but not returned (404 in batch) — cache as null.
    for (const a of slice) {
      if (!seen.has(a)) cache.set(a, { record: null, ts: t });
    }
  }

  return result;
}

export function _resetIdentityCacheForTests(): void {
  cache.clear();
}
