import bs58 from 'bs58';
import { assertHeliusBudget, recordHeliusCredits } from '../../services/helius-budget.js';
import { SCAN_MAX_PAGES, VOTE_PROGRAM_ID } from './constants.js';

export interface ScannedTx {
  signature: string;
  slot: number;
  /** True for a plain vote: the only instruction is a Vote-program vote (not Withdraw/Authorize/…). */
  isVote: boolean;
  /** Lamport change of the scanned address in this tx (fees included). */
  delta: bigint;
}

export interface ValidatorRpc {
  getEpochInfo(): Promise<{ epoch: number; absoluteSlot: number }>;
  getInflationReward(vote: string, epoch: number): Promise<{ amount: bigint; postBalance: bigint; effectiveSlot: number } | null>;
  getSlotLeaders(startSlot: number, limit: number): Promise<string[]>;
  getBlockReward(slot: number, identity: string): Promise<{ lamports: bigint; postBalance: bigint } | null>;
  getBlockTime(slot: number): Promise<number | null>;
  getFirstTxAtOrAfter(address: string, slot: number): Promise<{ slot: number; preBalance: bigint } | null>;
  scanAddressTxs(address: string, fromSlot: number, toSlot: number): AsyncGenerator<ScannedTx>;
  getSignatures(address: string): Promise<Array<{ signature: string; slot: number }>>;
  /** Current withdraw authority of a vote account, or null if the account is gone. */
  getVoteWithdrawer(vote: string): Promise<string | null>;
  /** Newest-first signature history up to `cap`; complete=false when the history is longer. */
  listSignatures(address: string, cap: number): Promise<{ signatures: Array<{ signature: string; slot: number }>; complete: boolean }>;
}

interface GtfaTx {
  slot: number;
  transaction: { signatures: string[]; message: { accountKeys: string[]; instructions: Array<{ programIdIndex: number; data?: string }> } };
  meta: { preBalances: number[]; postBalances: number[]; loadedAddresses?: { writable?: string[]; readonly?: string[] } } | null;
}

class RpcError extends Error {
  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }
}

function resolveRpcUrl(explicit?: string): string {
  if (explicit) return explicit;
  const env = process.env['HELIUS_RPC_URL'];
  if (env) return env;
  return `https://mainnet.helius-rpc.com/?api-key=${process.env['HELIUS_API_KEY'] ?? ''}`;
}

function keysOf(tx: GtfaTx): string[] {
  return [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
}

// VoteInstruction discriminants that cast a vote: Vote, VoteSwitch, UpdateVoteState(Switch), CompactUpdateVoteState(Switch), TowerSync(Switch).
const VOTE_CASTING_IX = new Set([2, 6, 8, 9, 12, 13, 14, 15]);

function isVoteCasting(data: string | undefined): boolean {
  if (!data) return false;
  const bytes = bs58.decode(data);
  if (bytes.length < 4) return false;
  return VOTE_CASTING_IX.has(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true));
}

function deltaFor(tx: GtfaTx, address: string): { pre: bigint; delta: bigint } | null {
  const i = keysOf(tx).indexOf(address);
  const pre = tx.meta?.preBalances[i];
  const post = tx.meta?.postBalances[i];
  if (i < 0 || pre == null || post == null) return null;
  return { pre: BigInt(pre), delta: BigInt(post) - BigInt(pre) };
}

export function createValidatorRpc(opts: { rpcUrl?: string; fetchImpl?: typeof fetch } = {}): ValidatorRpc {
  const url = resolveRpcUrl(opts.rpcUrl);
  const f = opts.fetchImpl ?? fetch;

  async function call<T>(method: string, params: unknown[], credits = 1): Promise<T> {
    // Gate per request, not per flow: a scan window is hundreds of 100-credit pages.
    assertHeliusBudget();
    recordHeliusCredits(credits);
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new RpcError(`RPC ${method} HTTP ${res.status}`, undefined);
    const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (json.error) throw new RpcError(`RPC ${method}: ${json.error.message ?? 'error'}`, json.error.code);
    return json.result as T;
  }

  return {
    async getEpochInfo() {
      return call<{ epoch: number; absoluteSlot: number }>('getEpochInfo', []);
    },

    async getInflationReward(vote, epoch) {
      const r = await call<Array<{ amount: number; postBalance: number; effectiveSlot: number } | null>>(
        'getInflationReward',
        [[vote], { epoch }],
      );
      const row = r[0];
      return row ? { amount: BigInt(row.amount), postBalance: BigInt(row.postBalance), effectiveSlot: row.effectiveSlot } : null;
    },

    async getSlotLeaders(startSlot, limit) {
      return call<string[]>('getSlotLeaders', [startSlot, limit]);
    },

    async getBlockReward(slot, identity) {
      try {
        const b = await call<{ rewards?: Array<{ pubkey: string; lamports: number; postBalance: number; rewardType: string | null }> } | null>(
          'getBlock',
          [slot, { transactionDetails: 'none', rewards: true, maxSupportedTransactionVersion: 0, commitment: 'finalized' }],
        );
        const r = b?.rewards?.find((x) => x.pubkey === identity && x.rewardType === 'Fee');
        return r ? { lamports: BigInt(r.lamports), postBalance: BigInt(r.postBalance) } : null;
      } catch (err) {
        // Skipped / unavailable leader slot: no block, no reward, no anchor.
        if (err instanceof RpcError && (err.code === -32007 || err.code === -32009 || /skipped/i.test(err.message))) return null;
        throw err;
      }
    },

    async getBlockTime(slot) {
      try {
        return await call<number | null>('getBlockTime', [slot]);
      } catch {
        return null;
      }
    },

    async getFirstTxAtOrAfter(address, slot) {
      const r = await call<{ data: GtfaTx[] }>(
        'getTransactionsForAddress',
        [address, { transactionDetails: 'full', limit: 1, sortOrder: 'asc', encoding: 'json', maxSupportedTransactionVersion: 0, filters: { slot: { gte: slot } } }],
        10,
      );
      const tx = r.data[0];
      if (!tx) return null;
      const d = deltaFor(tx, address);
      return d ? { slot: tx.slot, preBalance: d.pre } : null;
    },

    async *scanAddressTxs(address, fromSlot, toSlot) {
      let paginationToken: string | null = null;
      const seen = new Set<string>();
      let pages = 0;
      do {
        if (++pages > SCAN_MAX_PAGES) throw new Error(`scan window ${fromSlot}..${toSlot} of ${address} exceeds ${SCAN_MAX_PAGES} pages`);
        const page: { data: GtfaTx[]; paginationToken: string | null } = await call(
          'getTransactionsForAddress',
          [
            address,
            {
              transactionDetails: 'full',
              limit: 1000,
              sortOrder: 'asc',
              encoding: 'json',
              maxSupportedTransactionVersion: 0,
              filters: { slot: { gte: fromSlot, lte: toSlot } },
              ...(paginationToken ? { paginationToken } : {}),
            },
          ],
          100,
        );
        for (const tx of page.data) {
          const keys = keysOf(tx);
          const ix = tx.transaction.message.instructions;
          const isVote = ix.length === 1 && keys[ix[0]!.programIdIndex] === VOTE_PROGRAM_ID && isVoteCasting(ix[0]!.data);
          const d = deltaFor(tx, address);
          yield { signature: tx.transaction.signatures[0] ?? '', slot: tx.slot, isVote, delta: d?.delta ?? 0n };
        }
        // Each page costs 100 credits: an empty page or a repeated token would otherwise loop forever.
        if (page.data.length === 0 || !page.paginationToken || seen.has(page.paginationToken)) break;
        seen.add(page.paginationToken);
        paginationToken = page.paginationToken;
      } while (paginationToken);
    },

    async getSignatures(address) {
      const r = await call<Array<{ signature: string; slot: number }>>('getSignaturesForAddress', [address, { limit: 1000 }]);
      return r.map((s) => ({ signature: s.signature, slot: s.slot }));
    },
    async getVoteWithdrawer(vote) {
      const r = await call<{ value: { data?: { parsed?: { info?: { authorizedWithdrawer?: string } } } } | null }>('getAccountInfo', [vote, { encoding: 'jsonParsed' }]);
      return r.value?.data?.parsed?.info?.authorizedWithdrawer ?? null;
    },
    async listSignatures(address, cap) {
      const out: Array<{ signature: string; slot: number }> = [];
      let before: string | undefined;
      while (out.length < cap) {
        const page = await call<Array<{ signature: string; slot: number }>>('getSignaturesForAddress', [address, { limit: 1000, ...(before ? { before } : {}) }]);
        out.push(...page.map((s) => ({ signature: s.signature, slot: s.slot })));
        if (page.length < 1000) return { signatures: out, complete: true };
        before = page[page.length - 1]!.signature;
      }
      return { signatures: out, complete: false };
    },
  };
}
