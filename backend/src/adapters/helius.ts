import { ProxyAgent } from 'undici';
import type { EnhancedTransaction } from './helius-types.js';
import { withFetchTimeout } from '../lib/fetch-timeout.js';

// Node's RequestInit type via `@types/node`'s undici-types shim DOES
// include `dispatcher`, but it's typed against undici-types' own
// Dispatcher (incompatible with the actual undici package we depend on
// — they ship two separate Dispatcher symbol identities). Carry our own
// init shape (no extends) and cast through `unknown` to satisfy fetch.
interface FetchInitWithDispatcher {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  dispatcher?: unknown;
}

export interface HeliusBalanceItem {
  mint: string;
  symbol: string | null;
  name: string | null;
  balance: number;          // UI-readable, decimals already applied
  decimals: number;
  pricePerToken: number | null;
  usdValue: number | null;
  logoUri: string | null;
  tokenProgram: 'spl-token' | 'token-2022' | string;
}

export interface HeliusBalancesResponse {
  balances: HeliusBalanceItem[];
  totalUsdValue: number;
  pagination?: { page: number; limit: number; hasMore: boolean };
}

export interface HeliusIdentity {
  address: string;
  type: string;                 // "unknown" if not in Helius's catalog
  name?: string | null;
  category?: string | null;
  tags?: string[];
  domainNames?: string[];
}

export interface HeliusClientOptions {
  apiKey: string;
  walletApiBase?: string;
  enhancedApiBase?: string;
  /** RPC endpoint for DAS methods (getAsset/getAssetBatch). Different host from Enhanced REST API. */
  rpcBase?: string;
  /**
   * HTTP CONNECT proxy URL for Wallet API requests (`walletApiBase` host).
   * When set, all calls to `api.helius.xyz` route through this proxy via
   * undici.ProxyAgent. Other hosts (Enhanced API, RPC) bypass it and
   * connect directly. Designed as the workaround for Cloudflare WAF
   * blocks on our prod IP (see 2026-05-23 incident). Format: `http://host:port`.
   */
  walletProxyUrl?: string;
  fetchImpl?: typeof fetch;
  /** Hard per-request fetch timeout (ms). Default 60s. Guards against hung sockets. */
  fetchTimeoutMs?: number;
  /** Max RETRIES (beyond the first attempt) for transient 429/5xx. Default 4. */
  maxRetries?: number;
  /** Injectable sleep so tests don't actually wait. Default real setTimeout. */
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface GetTransactionsParams {
  address: string;
  limit?: number;
  beforeSignature?: string;
  afterSignature?: string;
  commitment?: 'finalized' | 'confirmed';
  type?: string;
  source?: string;
}

export class HeliusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = 'HeliusError';
  }
}

export function createHeliusClient(opts: HeliusClientOptions) {
  const apiKey = opts.apiKey;
  if (!apiKey) throw new Error('HeliusClient: apiKey is required');

  const walletBase = opts.walletApiBase ?? 'https://api.helius.xyz';
  const enhancedBase =
    opts.enhancedApiBase ?? 'https://api-mainnet.helius-rpc.com';
  const rpcBase = opts.rpcBase ?? 'https://mainnet.helius-rpc.com';
  // Wrap fetch with a hard per-request timeout so a hung socket can never block
  // the sync pipeline indefinitely (see fetch-timeout.ts).
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, opts.fetchTimeoutMs ?? 60_000);

  // Wallet-API-only proxy. We compare against the parsed walletBase host so
  // the proxy applies even if someone overrides `walletApiBase` to a
  // different mirror — but it does NOT apply to RPC / Enhanced API hosts
  // which we want to keep on direct connect (lower latency, fewer hops, and
  // they're not WAF-blocked).
  const walletHost = new URL(walletBase).host;
  const walletProxy: unknown = opts.walletProxyUrl
    ? new ProxyAgent(opts.walletProxyUrl)
    : null;
  const maxRetries = opts.maxRetries ?? 4;
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  function isTransient(status: number): boolean {
    return status === 429 || status >= 500;
  }

  // Backoff for retry attempt N (1-based): honor Retry-After if present, else
  // exponential with jitter. Capped so a bad streak can't sleep for minutes.
  function backoffMs(attempt: number, retryAfter: string | null): number {
    if (retryAfter) {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
    }
    const base = Math.min(1000 * 2 ** (attempt - 1), 15_000);
    return base + Math.floor((attempt * 137) % 250); // small deterministic jitter
  }

  // Shared fetch with bounded retry on transient 429/5xx. Re-ISSUES the request
  // each attempt (never re-reads a consumed body) and preserves the per-call
  // init (incl. the WAF-bypass dispatcher). Permanent 4xx fail fast.
  async function fetchWithRetry(url: URL, init: FetchInitWithDispatcher): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await f(url, init as unknown as RequestInit);
      if (res.ok || !isTransient(res.status) || attempt >= maxRetries) return res;
      const retryAfter = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
      await sleep(backoffMs(attempt + 1, retryAfter));
    }
  }

  async function request<T>(url: URL, opts: { authMode: 'header' | 'query' }): Promise<T> {
    if (opts.authMode === 'query') url.searchParams.set('api-key', apiKey);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.authMode === 'header') headers['X-Api-Key'] = apiKey;
    const init: FetchInitWithDispatcher = { headers };
    if (walletProxy && url.host === walletHost) init.dispatcher = walletProxy;
    const res = await fetchWithRetry(url, init);
    if (!res.ok) {
      const body = await res.text();
      throw new HeliusError(
        `Helius ${res.status} ${res.statusText} for ${url.pathname}`,
        res.status,
        body,
      );
    }
    return (await res.json()) as T;
  }

  return {
    /**
     * Wallet API: POST /v1/wallet/batch-identity
     *
     * Resolves up to 100 addresses in one call. Each entry returns
     * { address, type } at minimum; known CEX / protocol / KOL
     * addresses also include name, category, tags, and SNS / ANS
     * domain names. Unknown addresses come back as type: "unknown".
     */
    async getBatchIdentity(addresses: string[]): Promise<HeliusIdentity[]> {
      if (addresses.length === 0) return [];
      const url = new URL('/v1/wallet/batch-identity', walletBase);
      url.searchParams.set('api-key', apiKey);
      const init: FetchInitWithDispatcher = {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ addresses }),
      };
      if (walletProxy && url.host === walletHost) init.dispatcher = walletProxy;
      const res = await fetchWithRetry(url, init);
      if (!res.ok) {
        const body = await res.text();
        throw new HeliusError(`Helius ${res.status} ${res.statusText} for ${url.pathname}`, res.status, body);
      }
      return (await res.json()) as HeliusIdentity[];
    },

    /**
     * Wallet API: GET /v1/wallet/{wallet}/balances
     *
     * One-shot snapshot of native + SPL/Token-2022 holdings, with USD
     * pricing (DAS, hourly) and metadata (symbol, name, logoUri). Costs
     * 100 credits per request — used to enrich the Dashboard Holdings
     * with assets that aren't in our `transfers` ledger and to attach
     * logos to selectors.
     */
    async getBalances(p: { wallet: string; showZeroBalance?: boolean }): Promise<HeliusBalancesResponse> {
      const url = new URL(`/v1/wallet/${p.wallet}/balances`, walletBase);
      if (p.showZeroBalance) url.searchParams.set('showZeroBalance', 'true');
      url.searchParams.set('showNative', 'true');
      url.searchParams.set('showNfts', 'false');
      url.searchParams.set('limit', '100');
      return request<HeliusBalancesResponse>(url, { authMode: 'header' });
    },

    /** Enhanced API: GET /v0/addresses/{address}/transactions */
    async getTransactionsByAddress(
      p: GetTransactionsParams,
    ): Promise<EnhancedTransaction[]> {
      const url = new URL(
        `/v0/addresses/${p.address}/transactions`,
        enhancedBase,
      );
      if (p.limit !== undefined) url.searchParams.set('limit', String(p.limit));
      if (p.beforeSignature)
        url.searchParams.set('before-signature', p.beforeSignature);
      if (p.afterSignature)
        url.searchParams.set('after-signature', p.afterSignature);
      if (p.commitment) url.searchParams.set('commitment', p.commitment);
      if (p.type) url.searchParams.set('type', p.type);
      if (p.source) url.searchParams.set('source', p.source);
      return request<EnhancedTransaction[]>(url, { authMode: 'query' });
    },

    /**
     * Enhanced API: POST /v0/transactions — batch lookup of enhanced
     * transaction details by an arbitrary signature list (up to ~100
     * per request). Used by the ATA-aware sync path: signatures
     * discovered via Solana RPC `getSignaturesForAddress(ata)` aren't
     * paginatable through `/v0/addresses/{owner}/transactions` (the
     * owner pubkey isn't in accountKeys), so we batch-resolve them
     * here.
     */
    async getTransactionsBatch(signatures: string[]): Promise<EnhancedTransaction[]> {
      if (signatures.length === 0) return [];
      const url = new URL('/v0/transactions', enhancedBase);
      url.searchParams.set('api-key', apiKey);
      const res = await fetchWithRetry(url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ transactions: signatures }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new HeliusError(
          `Helius ${res.status} ${res.statusText} for ${url.pathname}`,
          res.status,
          body,
        );
      }
      const arr = (await res.json()) as Array<EnhancedTransaction | null>;
      return arr.filter((t): t is EnhancedTransaction => t !== null);
    },

    /**
     * Iterate transactions for an address across pages (descending).
     * Uses the last signature of each page as `before-signature` for the next.
     * Stops when a page is empty or shorter than `limit`, or when `maxPages` is reached.
     */
    async *iterateTransactionsByAddress(
      p: GetTransactionsParams & { maxPages?: number },
    ): AsyncGenerator<EnhancedTransaction, void, void> {
      const pageSize = p.limit ?? 100;
      const maxPages = p.maxPages ?? Infinity;
      let before = p.beforeSignature;
      let pages = 0;
      while (pages < maxPages) {
        const page = await this.getTransactionsByAddress({
          ...p,
          limit: pageSize,
          beforeSignature: before,
        });
        for (const tx of page) yield tx;
        if (page.length < pageSize) break;
        before = page[page.length - 1]!.signature;
        pages += 1;
      }
    },

    /**
     * DAS RPC: getAssetBatch — fetches token metadata (symbol/decimals) for up to ~1000 mints.
     * Returns a Map from mint to {symbol, decimals}. Mints with no metadata are absent.
     */
    async getAssetBatch(
      mints: string[],
    ): Promise<Map<string, { symbol: string | null; decimals: number | null }>> {
      const result = new Map<string, { symbol: string | null; decimals: number | null }>();
      if (mints.length === 0) return result;

      const url = new URL('/', rpcBase);
      url.searchParams.set('api-key', apiKey);

      // Helius caps batch at ~1000; chunk to be safe.
      const CHUNK = 100;
      for (let i = 0; i < mints.length; i += CHUNK) {
        const ids = mints.slice(i, i + CHUNK);
        const res = await f(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'getAssetBatch',
            method: 'getAssetBatch',
            params: { ids },
          }),
        });
        if (!res.ok) {
          throw new HeliusError(
            `Helius DAS ${res.status} ${res.statusText}`,
            res.status,
            await res.text(),
          );
        }
        const json = (await res.json()) as { result?: Array<DasAsset | null>; error?: unknown };
        if (json.error) throw new HeliusError(`DAS error: ${JSON.stringify(json.error)}`, 0, '');
        const arr = json.result ?? [];
        for (let j = 0; j < ids.length; j++) {
          const a = arr[j];
          if (!a) continue;
          const symbol =
            a.token_info?.symbol ??
            a.content?.metadata?.symbol ??
            null;
          const decimals = a.token_info?.decimals ?? null;
          result.set(ids[j]!, { symbol: symbol ?? null, decimals });
        }
      }
      return result;
    },
  };
}

interface DasAsset {
  id: string;
  token_info?: { symbol?: string; decimals?: number };
  content?: { metadata?: { symbol?: string } };
}

export type HeliusClient = ReturnType<typeof createHeliusClient>;
