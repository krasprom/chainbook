/**
 * CoinGecko historical price fallback — a SECONDARY source used after DefiLlama
 * for (mint, timestamp) pairs DefiLlama couldn't price. DefiLlama covers most
 * Solana tokens; CoinGecko occasionally has a real token DefiLlama lacks. The
 * long tail (mem/airdrop coins) is priced by NEITHER, so this is a modest
 * top-up, not a cure-all.
 *
 * Constraints that shape the design:
 *  - Per-CONTRACT endpoint: /coins/solana/contract/<mint>/market_chart/range.
 *    No mint batching (unlike DefiLlama), so it's one HTTP call per mint.
 *  - Demo tier is heavily rate-limited (~30 req/min). We therefore BOUND the
 *    number of distinct mints per run (maxMints) so a big backfill can't hang.
 *  - Disabled without a key (empty COINGECKO_API_KEY) → returns nothing, makes
 *    no request; DefiLlama-only behaviour is unchanged.
 *
 * market_chart/range returns { prices: [[unixMs, usd], …] }; we pick the point
 * closest to the target timestamp within a tolerance window.
 */

export interface CoingeckoPair {
  mint: string;
  timestamp: number; // seconds
}

export interface CoingeckoOptions {
  /** Demo API key (x-cg-demo-api-key). Empty → fallback disabled. */
  apiKey?: string;
  /** Max distinct mints to query in one run (demo rate-limit guard). Default 25. */
  maxMints?: number;
  /** Only accept a datapoint within this many seconds of the target. Default 12h. */
  toleranceSeconds?: number;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Sleep between per-mint requests to respect the demo rate limit. Default real. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** ms to wait between mint requests (demo ~30/min → ~2100ms). Default 2100. */
  perMintDelayMs?: number;
  /**
   * Demo tier only serves the last N days of history — an older `from` returns
   * 401 (error_code 10012). We skip such timestamps BEFORE the request to save
   * a wasted rate-limited call. Default 365 (the demo limit). Set higher/0 to
   * disable when a paid key has full history.
   */
  maxHistoryDays?: number;
  /** Test seam — defaults to Date.now. Used only for the history-window guard. */
  now?: () => number;
}

const DEFAULT_MAX_MINTS = 25;
const DEFAULT_TOLERANCE_S = 12 * 3600;
const DEFAULT_PER_MINT_DELAY_MS = 2100;
const DEFAULT_MAX_HISTORY_DAYS = 365;

interface RangeResponse {
  prices?: Array<[number, number]>; // [unixMs, usd]
}

/**
 * Fetch a USD price per distinct mint from CoinGecko historical data, keyed by
 * the pair's timestamp. Returns a Map<mint, price>. Best-effort: a mint with no
 * data, an error, or a 429 is simply omitted. Bounded by `maxMints`.
 */
export async function fetchCoingeckoHistorical(
  pairs: readonly CoingeckoPair[],
  opts: CoingeckoOptions = {},
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey) return out; // disabled without a key — no request, no cost.

  const f = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? 'https://api.coingecko.com';
  const maxMints = opts.maxMints ?? DEFAULT_MAX_MINTS;
  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_S;
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const perMintDelay = opts.perMintDelayMs ?? DEFAULT_PER_MINT_DELAY_MS;
  const maxHistoryDays = opts.maxHistoryDays ?? DEFAULT_MAX_HISTORY_DAYS;
  const nowS = Math.floor((opts.now ?? Date.now)() / 1000);
  // Demo tier serves only the last N days; anything older 401s. Skip pre-request.
  const oldestAllowedTs = maxHistoryDays > 0 ? nowS - maxHistoryDays * 86400 : -Infinity;

  // One representative timestamp per mint (first seen). market_chart/range is
  // fetched around it with a symmetric window. Skip out-of-window timestamps so
  // a wasted rate-limited call isn't spent on a guaranteed 401.
  const tsByMint = new Map<string, number>();
  for (const p of pairs) {
    if (p.timestamp < oldestAllowedTs) continue;
    if (!tsByMint.has(p.mint)) tsByMint.set(p.mint, p.timestamp);
  }

  let queried = 0;
  for (const [mint, ts] of tsByMint) {
    if (queried >= maxMints) break;
    queried += 1;
    if (queried > 1) await sleep(perMintDelay); // pace demo-tier requests

    const from = ts - tolerance;
    const to = ts + tolerance;
    const url =
      `${base}/api/v3/coins/solana/contract/${encodeURIComponent(mint)}/market_chart/range` +
      `?vs_currency=usd&from=${from}&to=${to}`;
    let res: Response;
    try {
      res = await f(url, { headers: { accept: 'application/json', 'x-cg-demo-api-key': apiKey } });
    } catch {
      continue; // network glitch — skip this mint
    }
    if (!res.ok) continue; // 429 / 4xx / 5xx — skip (backfill re-tries next run)
    let json: RangeResponse;
    try {
      json = (await res.json()) as RangeResponse;
    } catch {
      continue;
    }
    const points = json.prices ?? [];
    if (points.length === 0) continue;

    // Pick the datapoint closest to the target timestamp, within tolerance.
    const targetMs = ts * 1000;
    let best: { price: number; delta: number } | null = null;
    for (const [ms, price] of points) {
      const delta = Math.abs(ms - targetMs);
      if (delta > tolerance * 1000) continue;
      if (!best || delta < best.delta) best = { price, delta };
    }
    if (best) out.set(mint, best.price);
  }
  return out;
}
