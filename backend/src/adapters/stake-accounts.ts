/**
 * Solana stake-account fetching + parsing.
 *
 * Stake accounts on Solana are owned by the Stake Program. The withdrawer
 * authority on the account controls who can drain the lamports — that's
 * how we map "wallet → its stake delegations".
 *
 * Layout (StakeStateV2):
 *   0..4    discriminant (u32 LE): 0=Uninitialized, 1=Initialized, 2=Stake
 *   4..12   meta.rent_exempt_reserve (u64 LE)
 *   12..44  meta.authorized.staker (Pubkey, 32B)
 *   44..76  meta.authorized.withdrawer (Pubkey, 32B)  ← we filter on this
 *   76..124 meta.lockup (48B)
 *   124..156 stake.delegation.voter_pubkey (Pubkey, 32B)   (only if state=Stake)
 *   156..164 stake.delegation.stake (u64 LE, lamports)
 *   164..172 stake.delegation.activation_epoch (u64 LE)
 *   172..180 stake.delegation.deactivation_epoch (u64 LE)  (u64::MAX = active forever)
 *
 * We use Solana JSON-RPC (via Helius) — same connection as
 * adapters/onchain-balances. Keeps it free vs Helius DAS calls.
 */
import bs58 from 'bs58';
import { BoundedMap } from '../lib/bounded-map.js';

export const STAKE_PROGRAM_ID = 'Stake11111111111111111111111111111111111111';
const U64_MAX = 0xffffffffffffffffn;

export type StakeState = 'active' | 'activating' | 'deactivating' | 'inactive' | 'undelegated';

export interface StakeAccount {
  pubkey: string;
  /** Withdrawer authority — the wallet "owning" this stake. */
  withdrawer: string;
  /** Voter (validator) pubkey — null when state=Initialized (not delegated). */
  voter: string | null;
  /** Delegated stake in lamports (0 if undelegated). */
  stakeLamports: bigint;
  /** Total account lamports (delegated stake + rent-exempt reserve). */
  totalLamports: bigint;
  activationEpoch: bigint | null;
  deactivationEpoch: bigint | null;
  state: StakeState;
}

export interface FetchStakeOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  /** Test seam — current cluster epoch used for active/deactivating split. */
  currentEpoch?: bigint;
  now?: () => number;
}

const TTL_MS = 60_000;
interface CachedEntry { data: StakeAccount[]; ts: number }
const cache = new BoundedMap<string, CachedEntry>(5000); // address-keyed; bound residency (DASH-005)
// In-flight de-dup so concurrent dashboard endpoints (/holdings, /stake,
// /timeseries) don't each fire the same getProgramAccounts on a cold cache.
const inflight = new Map<string, Promise<StakeAccount[]>>();

interface RpcProgramAccount {
  pubkey: string;
  account: { data: [string, string]; lamports: number };
}

interface RpcResponse<T> { result?: T; error?: { message?: string } }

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

function readU64LE(buf: Buffer, offset: number): bigint {
  // Buffer.readBigUInt64LE exists; just delegate.
  return buf.readBigUInt64LE(offset);
}

function classify(account: StakeAccount, currentEpoch: bigint): StakeState {
  if (account.voter === null) return 'undelegated';
  if (account.deactivationEpoch === null || account.deactivationEpoch === U64_MAX) {
    if (account.activationEpoch !== null && account.activationEpoch >= currentEpoch) return 'activating';
    return 'active';
  }
  if (account.deactivationEpoch >= currentEpoch) return 'deactivating';
  return 'inactive';
}

/** Parse a single base64-encoded stake account `data`. Returns null on shape mismatch. */
function parseStakeAccountData(pubkey: string, base64Data: string, lamports: number): Omit<StakeAccount, 'state'> | null {
  const buf = Buffer.from(base64Data, 'base64');
  if (buf.length < 44 + 32) return null;
  const discriminant = buf.readUInt32LE(0);
  if (discriminant !== 1 && discriminant !== 2) return null;

  const withdrawer = bs58.encode(buf.subarray(44, 76));

  if (discriminant === 1 || buf.length < 180) {
    return {
      pubkey,
      withdrawer,
      voter: null,
      stakeLamports: 0n,
      totalLamports: BigInt(lamports),
      activationEpoch: null,
      deactivationEpoch: null,
    };
  }

  const voter = bs58.encode(buf.subarray(124, 156));
  const stakeLamports = readU64LE(buf, 156);
  const activationEpoch = readU64LE(buf, 164);
  const deactivationEpoch = readU64LE(buf, 172);
  return {
    pubkey,
    withdrawer,
    voter,
    stakeLamports,
    totalLamports: BigInt(lamports),
    activationEpoch,
    deactivationEpoch,
  };
}

/**
 * Fetch the current cluster epoch. Cached briefly per process — epoch
 * advances every ~2 days, so we don't need a fresh value per call.
 */
let epochCache: { epoch: bigint; ts: number } | null = null;
async function fetchCurrentEpoch(rpcUrl: string, f: typeof fetch, now: () => number): Promise<bigint> {
  const t = now();
  if (epochCache && t - epochCache.ts < 5 * 60_000) return epochCache.epoch;
  const result = await rpc<{ epoch: number }>(rpcUrl, 'getEpochInfo', [], f);
  const epoch = BigInt(result?.epoch ?? 0);
  epochCache = { epoch, ts: t };
  return epoch;
}

/**
 * Return all stake accounts where the *withdrawer* authority is `address`.
 * 60s TTL cache per address.
 */
export async function getStakeAccounts(
  address: string,
  opts: FetchStakeOptions = {},
): Promise<StakeAccount[]> {
  const now = opts.now ?? Date.now;
  const t = now();
  const hit = cache.get(address);
  if (hit && t - hit.ts < TTL_MS) return hit.data;

  const pending = inflight.get(address);
  if (pending) return pending;
  const p = fetchStakeAccounts(address, opts).finally(() => inflight.delete(address));
  inflight.set(address, p);
  return p;
}

async function fetchStakeAccounts(
  address: string,
  opts: FetchStakeOptions,
): Promise<StakeAccount[]> {
  const now = opts.now ?? Date.now;
  const t = now();
  const apiKey = process.env['HELIUS_API_KEY'] ?? '';
  const rpcUrl = opts.rpcUrl ?? `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const f = opts.fetchImpl ?? fetch;

  const epoch = opts.currentEpoch ?? (await fetchCurrentEpoch(rpcUrl, f, now));

  const result = await rpc<RpcProgramAccount[]>(
    rpcUrl,
    'getProgramAccounts',
    [
      STAKE_PROGRAM_ID,
      {
        encoding: 'base64',
        filters: [{ memcmp: { offset: 44, bytes: address } }],
      },
    ],
    f,
  );

  const accounts: StakeAccount[] = [];
  for (const row of result ?? []) {
    const [data, encoding] = row.account.data;
    if (encoding !== 'base64') continue;
    const parsed = parseStakeAccountData(row.pubkey, data, row.account.lamports);
    if (!parsed) continue;
    accounts.push({ ...parsed, state: classify({ ...parsed, state: 'active' }, epoch) });
  }

  cache.set(address, { data: accounts, ts: t });
  return accounts;
}

export function _resetStakeCacheForTests(): void {
  cache.clear();
  inflight.clear();
  epochCache = null;
}
