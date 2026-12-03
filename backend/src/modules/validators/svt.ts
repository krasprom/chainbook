import { withFetchTimeout } from '../../lib/fetch-timeout.js';
import { SVT_BASE_URL } from './constants.js';
import type { TrilliumFetchResult, TrilliumRow } from './trillium.js';

const FIELDS = ['voteId', 'validatorId', 'epoch', 'votingFee', 'votingReward', 'commissionReward', 'jitoReward'];

const lamports = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

export function parseSvtEpoch(json: unknown): TrilliumRow[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error('svt: expected { data: [] }');
  const out: TrilliumRow[] = [];
  for (const r of data) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const vote = o['voteId'];
    const identity = o['validatorId'];
    const epoch = o['epoch'];
    const blockReward = lamports(o['votingReward']);
    const inflation = lamports(o['commissionReward']);
    if (typeof vote !== 'string' || typeof identity !== 'string' || typeof epoch !== 'number' || blockReward == null || inflation == null) continue;
    // SVT fills gaps with zeros: a voting validator always pays vote fees, so 0 means unknown, and all-zero means no data.
    const voteCost = lamports(o['votingFee']);
    if (voteCost === 0n && blockReward === 0n) continue;
    out.push({
      epoch,
      voteAddress: vote,
      identityAddress: identity,
      blockRewardLamports: blockReward,
      voteCostLamports: voteCost === 0n ? null : voteCost,
      mevToValidatorLamports: lamports(o['jitoReward']) ?? 0n,
      inflationLamports: inflation,
    });
  }
  return out;
}

export async function fetchSvtEpoch(
  epoch: number,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<TrilliumFetchResult> {
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, 60_000);
  const q = new URLSearchParams({ network: 'mainnet', select: FIELDS.join(','), epoch_from: String(epoch), epoch_count: '1' });
  try {
    const res = await f(`${opts.baseUrl ?? SVT_BASE_URL}/validators-history/history?${q}`);
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'unavailable', error: `HTTP ${res.status}` };
    const rows = parseSvtEpoch(await res.json()).filter((r) => r.epoch === epoch);
    return rows.length > 0 ? { kind: 'ok', rows } : { kind: 'not_found' };
  } catch (err) {
    return { kind: 'unavailable', error: err instanceof Error ? err.message : String(err) };
  }
}
