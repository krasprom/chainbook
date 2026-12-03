/**
 * Preflight check before allowing a wallet to be imported.
 *
 * Classifies validator vote/identity accounts (handled by the validator module) and rejects high-frequency wallets:
 *   1. Validator vote accounts and identity accounts (sourced from RPC
 *      `getVoteAccounts`, current + delinquent, cached process-wide for 1h).
 *   2. High-frequency wallets — if `getSignaturesForAddress(limit=1000)`
 *      comes back with 1000 sigs spanning < 6h of wall time, the wallet
 *      generates > ~170 tx/h and chainbook's sync caps would chop its
 *      history into uselessness.
 *
 * Fail-closed: any RPC error throws — the route turns it into HTTP 503.
 * If the RPC is unhealthy, sync wouldn't have worked anyway.
 */

import type { ValidatorPair } from './module-registry.js';

const VALIDATOR_CACHE_TTL_MS = 60 * 60 * 1000; // 1h
const DENSITY_SIG_LIMIT = 1000;
const DENSITY_MAX_SPAN_SECONDS = 6 * 60 * 60; // 6h

export type EligibilityResult =
  | { ok: true }
  | { ok: false; reason: 'validator'; validator: ValidatorPair }
  | { ok: false; reason: 'high_frequency'; details?: { txCount?: number; spanSeconds?: number } };

export interface CheckOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface ValidatorSets {
  identityByVote: Map<string, string>;
  voteByIdentity: Map<string, string>;
}

let validatorCache: { fetchedAt: number; sets: ValidatorSets } | null = null;

/** Test helper. */
export function _resetValidatorCacheForTests(): void {
  validatorCache = null;
}

interface VoteAccountEntry {
  votePubkey: string;
  nodePubkey: string;
}
interface GetVoteAccountsResult {
  current: VoteAccountEntry[];
  delinquent: VoteAccountEntry[];
}

interface SignatureEntry {
  signature: string;
  blockTime: number | null;
}

async function rpcOrThrow<T>(
  url: string,
  method: string,
  params: unknown[],
  f: typeof fetch,
): Promise<T> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`RPC ${method} HTTP ${res.status}`);
  }
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error) {
    throw new Error(`RPC ${method} error: ${json.error.message ?? 'unknown'}`);
  }
  if (json.result === undefined) {
    throw new Error(`RPC ${method} returned no result`);
  }
  return json.result;
}

function resolveRpcUrl(opts: CheckOptions): string {
  if (opts.rpcUrl) return opts.rpcUrl;
  const explicit = process.env['HELIUS_RPC_URL'];
  if (explicit) return explicit;
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  return `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
}

async function getValidatorSets(opts: CheckOptions): Promise<ValidatorSets> {
  const t = (opts.now ?? Date.now)();
  if (validatorCache && t - validatorCache.fetchedAt < VALIDATOR_CACHE_TTL_MS) {
    return validatorCache.sets;
  }
  const url = resolveRpcUrl(opts);
  const f = opts.fetchImpl ?? fetch;
  const result = await rpcOrThrow<GetVoteAccountsResult>(url, 'getVoteAccounts', [], f);
  const all = [...(result.current ?? []), ...(result.delinquent ?? [])];
  const sets: ValidatorSets = {
    identityByVote: new Map(all.map((v) => [v.votePubkey, v.nodePubkey] as const)),
    voteByIdentity: new Map(all.map((v) => [v.nodePubkey, v.votePubkey] as const)),
  };
  validatorCache = { fetchedAt: t, sets };
  return sets;
}

export async function checkWalletEligibility(
  address: string,
  opts: CheckOptions = {},
): Promise<EligibilityResult> {
  // Test-mode bypass. Same shape as KAMINO_ENABLED etc.: env default is
  // enabled, tests set it to 'false' in setup.ts so existing wallet-
  // creation flows don't try to reach Helius RPC.
  if (process.env['WALLET_IMPORT_GUARD_ENABLED'] === 'false') {
    return { ok: true };
  }
  // Rule A — validator registry (cached, fast). The caller decides whether the
  // validator module may take it; core never imports it as a plain wallet.
  const sets = await getValidatorSets(opts);
  const identity = sets.identityByVote.get(address);
  if (identity) return { ok: false, reason: 'validator', validator: { vote: address, identity } };
  const vote = sets.voteByIdentity.get(address);
  if (vote) return { ok: false, reason: 'validator', validator: { vote, identity: address } };

  // Rule B — density heuristic. `getSignaturesForAddress` returns newest
  // first; if 1000 of them fit in a 6h window the wallet is firing
  // faster than chainbook's sync budget can keep up with.
  const url = resolveRpcUrl(opts);
  const f = opts.fetchImpl ?? fetch;
  const sigs = await rpcOrThrow<SignatureEntry[]>(
    url,
    'getSignaturesForAddress',
    [address, { limit: DENSITY_SIG_LIMIT }],
    f,
  );
  if (!Array.isArray(sigs) || sigs.length < DENSITY_SIG_LIMIT) {
    return { ok: true };
  }
  const newest = sigs[0]?.blockTime;
  const oldest = sigs[sigs.length - 1]?.blockTime;
  if (typeof newest !== 'number' || typeof oldest !== 'number') {
    // Missing blockTimes — RPC anomaly, don't punish the user. Pass.
    return { ok: true };
  }
  const spanSeconds = newest - oldest;
  if (spanSeconds < DENSITY_MAX_SPAN_SECONDS) {
    return {
      ok: false,
      reason: 'high_frequency',
      details: { txCount: DENSITY_SIG_LIMIT, spanSeconds },
    };
  }
  return { ok: true };
}
