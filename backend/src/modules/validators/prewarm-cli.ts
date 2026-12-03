import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { SVT_FIRST_EPOCH } from './constants.js';
import { ensureEpochStats, type StatsSource } from './repo.js';
import { fetchSvtEpoch } from './svt.js';
import { fetchTrilliumEpoch } from './trillium.js';

const DEFAULT_SOURCES: StatsSource[] = [
  { name: 'svt', fetch: (e) => fetchSvtEpoch(e) },
  { name: 'trillium', fetch: (e) => fetchTrilliumEpoch(e) },
];

export async function prewarmEpochStats(
  from: number,
  to: number,
  opts: { sources?: StatsSource[]; log?: (s: string) => void } = {},
): Promise<{ ok: number; notFound: number; unavailable: number }> {
  const sources = opts.sources ?? DEFAULT_SOURCES;
  const log = opts.log ?? console.log;
  const out = { ok: 0, notFound: 0, unavailable: 0 };
  for (let e = Math.max(from, SVT_FIRST_EPOCH); e <= to; e++) {
    const r = await ensureEpochStats(e, sources);
    if (r === 'ok') out.ok++;
    else if (r === 'not_found') out.notFound++;
    else out.unavailable++;
    log(`[prewarm] epoch ${e}: ${r}`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const from = Number(process.argv[2] ?? SVT_FIRST_EPOCH);
  const to = Number(process.argv[3] ?? from);
  prewarmEpochStats(from, to)
    .then((r) => { console.log('[prewarm] done', r); process.exit(0); })
    .catch((err) => { console.error('[prewarm] failed', err); process.exit(1); });
}
