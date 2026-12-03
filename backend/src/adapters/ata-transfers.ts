/**
 * ATA-only transfer discovery.
 *
 * Solana's address-paginated APIs (RPC `getSignaturesForAddress`,
 * Helius Wallet API, Helius Enhanced GET `/addresses/.../transactions`)
 * only surface transactions where the wallet *root* pubkey appears in
 * `accountKeys`. SPL token transfers to a user's ATA only have the
 * ATA pubkey in `accountKeys`, NOT its owner — so plain `BvR… → owner's
 * USDC ATA` transfers are invisible to those endpoints when paginating
 * by the wallet's root.
 *
 * To recover them, we enumerate the ATAs currently owned by the wallet
 * (via `getTokenAccountsByOwner` for both Token + Token-2022 programs),
 * paginate `getSignaturesForAddress` against each ATA, then batch-fetch
 * tx detail via Helius Enhanced POST `/v0/transactions`. The detail
 * goes through the same normalize → insert pipeline as the wallet-root
 * sync, so any duplicate sigs produced by the dual fetch are collapsed
 * by the dedup_key on INSERT.
 *
 * MVP scope: currently-open ATAs only. Closed ATAs (whose history may
 * still hold value) require deriving canonical PDAs from
 * `(owner, mint)` — left for a follow-up.
 */
import type { EnhancedTransaction } from './helius-types.js';
import { withFetchTimeout } from '../lib/fetch-timeout.js';

// Hard per-request timeout — a hung RPC/Enhanced socket must not stall a sync.
const ATA_FETCH_TIMEOUT_MS = 60_000;

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export interface AtaTransfersOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  /** Max pages per ATA when walking its sig history. 1000 sigs / page,
   *  so the default of 50 covers up to 50,000 historical sigs per ATA. */
  maxPagesPerAta?: number;
  /** How many ATAs to walk concurrently. Default 6 — bounded to stay under
   *  the Helius rate limit when a wallet holds many token accounts. */
  ataConcurrency?: number;
  /** Per-ATA high-water mark from a previous COMPLETE walk (ata → newest sig).
   *  Passed as `until` to getSignaturesForAddress so each walk stops there and
   *  only newer sigs are pulled — incremental discovery instead of a full
   *  re-walk every sync. Omit for a cold/full walk. */
  cursors?: ReadonlyMap<string, string>;
}

export interface AtaDiscovery {
  /** New signatures (not in knownSigs) discovered across all ATAs. */
  signatures: string[];
  /** New high-water marks to persist: ata → newest sig, ONLY for ATAs whose
   *  walk completed without hitting the page cap (a capped walk left older
   *  sigs unseen, so its newest sig isn't a safe floor yet). */
  cursors: Map<string, string>;
}

interface RpcResponse<T> { result?: T; error?: { message?: string } }
interface RpcSignature { signature: string; err: unknown; blockTime: number | null }

async function rpc<T>(
  url: string,
  method: string,
  params: unknown[],
  f: typeof fetch,
): Promise<T | null> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as RpcResponse<T>;
  return json.result ?? null;
}

/**
 * List ATA pubkeys currently owned by `owner` for both SPL Token and
 * Token-2022 programs. Closed ATAs are NOT returned — they don't exist
 * on-chain anymore.
 */
export async function enumerateAtas(
  owner: string,
  opts: AtaTransfersOptions = {},
): Promise<string[]> {
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const url = opts.rpcUrl ?? `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, ATA_FETCH_TIMEOUT_MS);
  const out: string[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const r = await rpc<{ value: { pubkey: string }[] }>(
      url, 'getTokenAccountsByOwner',
      [owner, { programId }, { encoding: 'jsonParsed' }],
      f,
    );
    if (!r?.value) continue;
    for (const acc of r.value) out.push(acc.pubkey);
  }
  return out;
}

/**
 * Walk every ATA's sig history (descending) and yield the union of
 * signatures NOT yet present in `knownSigs`. Pagination per ATA stops
 * either when we hit a known sig (incremental sync) or the page-budget
 * is exhausted.
 *
 * Failed (`err != null`) sigs are skipped — they leave no balance
 * change and would just be noise in the ledger.
 */
export async function discoverNewAtaSigs(
  owner: string,
  knownSigs: ReadonlySet<string>,
  opts: AtaTransfersOptions = {},
): Promise<AtaDiscovery> {
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const url = opts.rpcUrl ?? `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, ATA_FETCH_TIMEOUT_MS);
  const maxPages = opts.maxPagesPerAta ?? 50;
  const cursors = opts.cursors;

  const atas = await enumerateAtas(owner, opts);
  if (atas.length === 0) return { signatures: [], cursors: new Map() };

  // Walk each ATA's history newest→oldest. With a persisted high-water mark we
  // pass it as `until`: the RPC returns sigs strictly NEWER than that sig, so a
  // routine sync only pulls what landed since the last complete walk instead of
  // re-paginating up to 50k historical sigs every time.
  //
  // Why `until`-by-high-water-mark is safe where stopping-at-first-known-sig is
  // NOT: the high-water mark is the ATA's OWN newest sig from a *complete* prior
  // walk, so everything at-or-below it was already considered. (Stopping at the
  // first KNOWN sig is unsafe because knownSigs mixes in root-visible sigs that
  // can sit ABOVE older ATA-only sigs we still need.) We only ADVANCE the mark
  // for a walk that finished without hitting the page cap — a capped walk left a
  // gap below the cap, so its newest sig isn't a safe floor; we leave the old
  // mark so next sync re-walks that range.
  //
  // Across ATAs this runs with bounded concurrency (each ATA still paginates
  // sequentially). The shared `found` Set is safe under JS's single thread:
  // mutations between awaits never interleave mid-operation. Bound concurrency
  // to respect the Helius rate limit when a wallet holds many ATAs.
  const found = new Set<string>();
  const newCursors = new Map<string, string>();
  const concurrency = opts.ataConcurrency ?? 6;

  async function walkAta(ata: string): Promise<void> {
    const until = cursors?.get(ata);
    let before: string | undefined;
    let pages = 0;
    let newest: string | undefined; // first sig of the first page = ATA's newest
    let completed = false;
    while (pages < maxPages) {
      const params: [string, { limit: number; before?: string; until?: string }] =
        [ata, { limit: 1000, ...(before ? { before } : {}), ...(until ? { until } : {}) }];
      const page = await rpc<RpcSignature[]>(url, 'getSignaturesForAddress', params, f);
      if (!page || page.length === 0) { completed = true; break; }
      if (newest === undefined && page[0]) newest = page[0].signature;
      for (const s of page) {
        if (s.err) continue;
        if (knownSigs.has(s.signature) || found.has(s.signature)) continue;
        found.add(s.signature);
      }
      if (page.length < 1000) { completed = true; break; } // reached end of (until-bounded) history
      before = page[page.length - 1]!.signature;
      pages++;
    }
    // Advance the high-water mark only on a complete walk. If nothing new came
    // back (newest undefined) keep any prior cursor — re-recording it is fine
    // but unnecessary; skip to avoid churn.
    if (completed && newest !== undefined) newCursors.set(ata, newest);
  }

  await mapWithConcurrency(atas, concurrency, walkAta);
  return { signatures: [...found], cursors: newCursors };
}

// Run `worker` over `items` with at most `limit` in flight at once. Errors
// propagate (first rejection wins) — matching the previous serial behavior
// where a failed RPC bubbled out of the loop.
async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners: Promise<void>[] = [];
  const n = Math.min(limit, items.length);
  for (let i = 0; i < n; i += 1) {
    runners.push(
      (async () => {
        while (next < items.length) {
          const idx = next;
          next += 1;
          await worker(items[idx]!);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

/**
 * Batch-fetch enhanced transaction detail via the Helius Enhanced POST
 * endpoint. Caller decides how to chunk; this just delegates per chunk
 * (max ~100 sigs per call as Helius enforces).
 */
export async function fetchTxDetailsInBatches(
  signatures: string[],
  fetchBatch: (sigs: string[]) => Promise<EnhancedTransaction[]>,
  chunkSize = 100,
): Promise<EnhancedTransaction[]> {
  const out: EnhancedTransaction[] = [];
  for (let i = 0; i < signatures.length; i += chunkSize) {
    const slice = signatures.slice(i, i + chunkSize);
    const txs = await fetchBatch(slice);
    out.push(...txs);
  }
  return out;
}
