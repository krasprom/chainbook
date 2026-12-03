import { withFetchTimeout } from '../../lib/fetch-timeout.js';
import { TRILLIUM_BASE_URL } from './constants.js';
import { solToLamports } from './epoch-math.js';

export interface TrilliumRow {
  epoch: number;
  voteAddress: string;
  identityAddress: string;
  blockRewardLamports: bigint;
  /** Trillium reports null vote cost for some older epochs. */
  voteCostLamports: bigint | null;
  mevToValidatorLamports: bigint;
  inflationLamports: bigint;
}

export type TrilliumFetchResult =
  | { kind: 'ok'; rows: TrilliumRow[] }
  | { kind: 'not_found' }
  | { kind: 'unavailable'; error: string };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseTrilliumEpoch(json: unknown): TrilliumRow[] {
  if (!Array.isArray(json)) throw new Error('trillium: expected an array');
  const out: TrilliumRow[] = [];
  for (const r of json) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const vote = o['vote_account_pubkey'];
    const identity = o['identity_pubkey'];
    const epoch = o['epoch'];
    if (typeof vote !== 'string' || typeof identity !== 'string' || typeof epoch !== 'number') continue;
    const voteCost = num(o['vote_cost']);
    out.push({
      epoch,
      voteAddress: vote,
      identityAddress: identity,
      blockRewardLamports: solToLamports(num(o['total_block_rewards_after_burn'])),
      voteCostLamports: voteCost == null ? null : solToLamports(voteCost),
      mevToValidatorLamports: solToLamports(num(o['mev_to_validator'])),
      inflationLamports: solToLamports(num(o['validator_inflation_reward'])),
    });
  }
  return out;
}

export async function fetchTrilliumEpoch(
  epoch: number,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<TrilliumFetchResult> {
  // Whole-epoch files are 8–14 MB; give them room.
  const f = withFetchTimeout(opts.fetchImpl ?? fetch, 120_000);
  try {
    const res = await f(`${opts.baseUrl ?? TRILLIUM_BASE_URL}/validator_rewards/${epoch}`);
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'unavailable', error: `HTTP ${res.status}` };
    return { kind: 'ok', rows: parseTrilliumEpoch(await res.json()) };
  } catch (err) {
    return { kind: 'unavailable', error: err instanceof Error ? err.message : String(err) };
  }
}
