import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrilliumEpoch, fetchTrilliumEpoch } from '../src/modules/validators/trillium.js';
import { parseSvtEpoch, fetchSvtEpoch } from '../src/modules/validators/svt.js';
import { createValidatorRpc, type ValidatorRpc } from '../src/modules/validators/rpc.js';
import { blockTimeNear } from '../src/modules/validators/block-time.js';
import { tipDistributionAddress, claimStatusAddress } from '../src/modules/validators/jito.js';
import { JITO_TIP_DISTRIBUTION_PROGRAM, SCAN_MAX_PAGES, VOTE_PROGRAM_ID } from '../src/modules/validators/constants.js';
import { tipClaimAmount } from '../src/modules/validators/jito.js';
import bs58 from 'bs58';
import { HeliusBudgetExhaustedError, _resetHeliusBudgetForTests } from '../src/services/helius-budget.js';
import type { EnhancedTransaction } from '../src/adapters/helius-types.js';

const here = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(here, 'fixtures', 'trillium-epoch-sample.json'), 'utf-8'));
const VOTE = 'BbM5kJgrwEj3tYFfBPnjcARB54wDUHkXmLUTkazUmt2x';
const IDENT = '6xWLi1TDSh65fWsSqE1zdvANTSuVDRMx4ghsGJwgunS8';

function rpcFetch(handler: (method: string, params: unknown[]) => unknown): typeof fetch {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const out = handler(body.method, body.params);
    const payload = out instanceof Error ? { jsonrpc: '2.0', id: 1, error: { code: -32007, message: out.message } } : { jsonrpc: '2.0', id: 1, result: out };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

describe('trillium', () => {
  it('parses lamports, keeps null vote_cost, drops malformed rows', () => {
    const rows = parseTrilliumEpoch(sample);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ epoch: 1050, voteAddress: VOTE, identityAddress: IDENT, blockRewardLamports: 28_162_420_000n, voteCostLamports: 2_153_700_000n, mevToValidatorLamports: 12_278_080_000n, inflationLamports: 10_334_260_000n });
    expect(rows[1]!.voteCostLamports).toBeNull();
  });
  it('maps 404 → not_found and 5xx/network → unavailable', async () => {
    const f404 = vi.fn(async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    expect(await fetchTrilliumEpoch(551, { fetchImpl: f404 })).toEqual({ kind: 'not_found' });
    const f500 = vi.fn(async () => new Response('x', { status: 503 })) as unknown as typeof fetch;
    expect((await fetchTrilliumEpoch(900, { fetchImpl: f500 })).kind).toBe('unavailable');
    const fok = vi.fn(async () => new Response(JSON.stringify(sample), { status: 200 })) as unknown as typeof fetch;
    const ok = await fetchTrilliumEpoch(1050, { fetchImpl: fok });
    expect(ok.kind === 'ok' && ok.rows.length).toBe(2);
  });
});

describe('svt validators history', () => {
  // Shape of api.validators.svt.one /validators-history/history (epoch 579, values in lamports as strings).
  const svtPage = { data: [
    { voteId: '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574', validatorId: '3x9nibnhgBHWKMRiGnsXJELRBjviQpKyigfrXtKW27KJ', epoch: 579, votingFee: '1482955000', votingReward: '413533362', commissionReward: '2262167559', jitoReward: '0' },
    { voteId: 'bad', epoch: 579 },
  ] };

  it('maps votingReward / votingFee / commissionReward / jitoReward to lamports and drops malformed rows', () => {
    expect(parseSvtEpoch(svtPage)).toEqual([{
      epoch: 579, voteAddress: '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574', identityAddress: '3x9nibnhgBHWKMRiGnsXJELRBjviQpKyigfrXtKW27KJ',
      blockRewardLamports: 413_533_362n, voteCostLamports: 1_482_955_000n, mevToValidatorLamports: 0n, inflationLamports: 2_262_167_559n,
    }]);
  });

  it('asks for one whole epoch; empty page → not_found, 5xx/network → unavailable', async () => {
    const seen: string[] = [];
    const fok = vi.fn(async (url: unknown) => { seen.push(String(url)); return new Response(JSON.stringify(svtPage), { status: 200 }); }) as unknown as typeof fetch;
    const ok = await fetchSvtEpoch(579, { fetchImpl: fok });
    expect(ok.kind === 'ok' && ok.rows.length).toBe(1);
    const q = new URL(seen[0]!).searchParams;
    expect([q.get('network'), q.get('epoch_from'), q.get('epoch_count'), q.get('vote_id')]).toEqual(['mainnet', '579', '1', null]);
    const fempty = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchSvtEpoch(300, { fetchImpl: fempty })).toEqual({ kind: 'not_found' });
    const f500 = vi.fn(async () => new Response('x', { status: 502 })) as unknown as typeof fetch;
    expect((await fetchSvtEpoch(579, { fetchImpl: f500 })).kind).toBe('unavailable');
  });

  it('a zero votingFee is unknown, and an all-zero row is no data (SVT leaves gaps as zeros, e.g. every validator in epochs 323–333)', () => {
    const base = svtPage.data[0]!;
    const rows = parseSvtEpoch({ data: [
      { ...base, votingFee: '0' },
      { ...base, voteId: 'ZeroRow1111111111111111111111111111111111111', votingFee: '0', votingReward: '0' },
    ] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ voteCostLamports: null, blockRewardLamports: 413_533_362n });
  });

  it('keeps only rows of the requested epoch', async () => {
    const mixed = { data: [{ ...svtPage.data[0], epoch: 578 }, svtPage.data[0]] };
    const f = vi.fn(async () => new Response(JSON.stringify(mixed), { status: 200 })) as unknown as typeof fetch;
    const r = await fetchSvtEpoch(579, { fetchImpl: f });
    expect(r.kind === 'ok' && r.rows.map((x) => x.epoch)).toEqual([579]);
  });
});

describe('jito PDAs (verified on mainnet 2026-10-12)', () => {
  it('derives TDA and ClaimStatus', async () => {
    const tda1050 = await tipDistributionAddress(VOTE, 1050);
    expect(tda1050).toBe('HWsGPKknk1vzn1Lcjdk565zhkcspmLqVXGE44XQeLQmF');
    expect(await claimStatusAddress(VOTE, tda1050)).toBe('EAyL9F93xA9MpEqEeofpxVaQ34ggQYk8VF5pswi81yZY');
    const tda1054 = await tipDistributionAddress(VOTE, 1054);
    expect(tda1054).toBe('DNyYK5F6t6ET4PT3381BP35j7TT7mDKgdVmhWjYK3Vk1');
    expect(await claimStatusAddress(VOTE, tda1054)).toBe('84DHiBp2EFQQ4faixLr5f2kCDXKm9v4kZWMnCYdJc3wg');
  });
});

describe('validator rpc', () => {
  it('inflation reward, block reward, skipped slot, GTFA anchor and scan', async () => {
    const rpc = createValidatorRpc({
      rpcUrl: 'http://rpc.test',
      fetchImpl: rpcFetch((method, params) => {
        if (method === 'getInflationReward') return [{ epoch: 1054, effectiveSlot: 455_760_000, amount: 8_460_246_003, postBalance: 9_460_256_003, commission: null }];
        if (method === 'getBlock' && params[0] === 1) return new Error('Slot 1 was skipped');
        if (method === 'getBlock') return { rewards: [{ pubkey: IDENT, lamports: 3_355_895, postBalance: 4_133_609_679, rewardType: 'Fee', commission: null }] };
        if (method === 'getTransactionsForAddress') {
          const p = params[1] as { limit: number; paginationToken?: string };
          // data = TowerSync (discriminant 14) header.
          const voteTx = { slot: 10, transaction: { signatures: ['voteSig'], message: { accountKeys: [IDENT, VOTE, VOTE_PROGRAM_ID], instructions: [{ programIdIndex: 2, data: 'GKk3MyzckKw8ckrs' }] } }, meta: { preBalances: [5_678_706_535, 0, 1], postBalances: [5_678_701_535, 0, 1] } };
          const xferTx = { slot: 11, transaction: { signatures: ['xferSig'], message: { accountKeys: [IDENT, 'Dest1111111111111111111111111111111111111111', '11111111111111111111111111111111'], instructions: [{ programIdIndex: 2 }] } }, meta: { preBalances: [5_678_701_535, 0, 1], postBalances: [3_678_696_535, 2_000_000_000, 1] } };
          if (p.limit === 1) return { data: [voteTx], paginationToken: null };
          return p.paginationToken ? { data: [xferTx], paginationToken: null } : { data: [voteTx], paginationToken: '10:0' };
        }
        throw new Error(`unexpected ${method}`);
      }),
    });
    expect(await rpc.getInflationReward(VOTE, 1054)).toEqual({ amount: 8_460_246_003n, postBalance: 9_460_256_003n, effectiveSlot: 455_760_000 });
    expect(await rpc.getBlockReward(1, IDENT)).toBeNull();
    expect(await rpc.getBlockReward(2, IDENT)).toEqual({ lamports: 3_355_895n, postBalance: 4_133_609_679n });
    expect(await rpc.getFirstTxAtOrAfter(IDENT, 0)).toEqual({ slot: 10, preBalance: 5_678_706_535n });
    const scanned = [];
    for await (const t of rpc.scanAddressTxs(IDENT, 0, 100)) scanned.push(t);
    expect(scanned).toEqual([
      { signature: 'voteSig', slot: 10, isVote: true, delta: -5_000n },
      { signature: 'xferSig', slot: 11, isVote: false, delta: -2_000_005_000n },
    ]);
  });

  it('a lone Vote-program Withdraw is not a vote (mainnet 22tvy4aQES…, 3.6 SOL out of the vote account)', async () => {
    const withdrawTx = { slot: 249_192_329, transaction: { signatures: ['withdrawSig'], message: { accountKeys: [IDENT, VOTE, 'Dest1111111111111111111111111111111111111111', VOTE_PROGRAM_ID], instructions: [{ programIdIndex: 3, data: '4HSo5Vtj78vSyKZ9' }] } }, meta: { preBalances: [5_000_000_000, 9_000_000_000, 0, 1], postBalances: [4_999_990_000, 5_400_000_000, 3_600_000_000, 1] } };
    const rpc = createValidatorRpc({ rpcUrl: 'http://rpc.test', fetchImpl: rpcFetch(() => ({ data: [withdrawTx], paginationToken: null })) });
    const scanned = [];
    for await (const t of rpc.scanAddressTxs(VOTE, 0, 300_000_000)) scanned.push(t);
    expect(scanned).toEqual([{ signature: 'withdrawSig', slot: 249_192_329, isVote: false, delta: -3_600_000_000n }]);
  });

  it('GTFA scan stops on an empty page or a repeated pagination token', async () => {
    const tx = (slot: number) => ({ slot, transaction: { signatures: [`s${slot}`], message: { accountKeys: [IDENT], instructions: [] } }, meta: { preBalances: [1], postBalances: [1] } });
    const scan = async (page: (token: string | undefined) => unknown) => {
      const f = rpcFetch((_m, params) => page((params[1] as { paginationToken?: string }).paginationToken));
      const out = [];
      for await (const t of createValidatorRpc({ rpcUrl: 'http://rpc.test', fetchImpl: f }).scanAddressTxs(IDENT, 0, 100)) out.push(t.slot);
      return { out, calls: (f as unknown as { mock: { calls: unknown[] } }).mock.calls.length };
    };
    expect(await scan((t) => ({ data: t ? [tx(2)] : [tx(1)], paginationToken: 'stuck' }))).toEqual({ out: [1, 2], calls: 2 });
    expect(await scan(() => ({ data: [], paginationToken: 'more' }))).toEqual({ out: [], calls: 1 });
  });

  it('every RPC call is gated by the daily Helius budget: a scan stops at the page that would exceed it', async () => {
    const tx = (slot: number) => ({ slot, transaction: { signatures: [`s${slot}`], message: { accountKeys: [IDENT], instructions: [] } }, meta: { preBalances: [1], postBalances: [1] } });
    let n = 0;
    const f = rpcFetch(() => ({ data: [tx(++n)], paginationToken: `t${n}` }));
    process.env['HELIUS_DAILY_CREDIT_BUDGET'] = '150';
    _resetHeliusBudgetForTests();
    try {
      const out: number[] = [];
      await expect((async () => {
        for await (const t of createValidatorRpc({ rpcUrl: 'http://rpc.test', fetchImpl: f }).scanAddressTxs(IDENT, 0, 1_000_000)) out.push(t.slot);
      })()).rejects.toBeInstanceOf(HeliusBudgetExhaustedError);
      // Page 1 spends 100 (< 150), page 2 spends another 100, page 3 is refused before fetch.
      expect(out).toEqual([1, 2]);
      expect((f as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(2);
    } finally {
      delete process.env['HELIUS_DAILY_CREDIT_BUDGET'];
      _resetHeliusBudgetForTests();
    }
  });

  it('GTFA scan aborts past SCAN_MAX_PAGES instead of paging an unbounded window', async () => {
    const tx = (slot: number) => ({ slot, transaction: { signatures: [`s${slot}`], message: { accountKeys: [IDENT], instructions: [] } }, meta: { preBalances: [1], postBalances: [1] } });
    let n = 0;
    const f = rpcFetch(() => ({ data: [tx(++n)], paginationToken: `t${n}` }));
    await expect((async () => {
      for await (const _t of createValidatorRpc({ rpcUrl: 'http://rpc.test', fetchImpl: f }).scanAddressTxs(IDENT, 0, 1_000_000)) { /* drain */ }
    })()).rejects.toThrow(/scan window/);
    expect((f as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(SCAN_MAX_PAGES);
  });
});

describe('tipClaimAmount', () => {
  const CLAIM = '84DHiBp2EFQQ4faixLr5f2kCDXKm9v4kZWMnCYdJc3wg';
  const TDA = 'DNyYK5F6t6ET4PT3381BP35j7TT7mDKgdVmhWjYK3Vk1';
  const SYS = '11111111111111111111111111111111';
  const claimData = (amount: bigint, disc: number[] = [62, 198, 214, 193, 213, 159, 108, 210]) => {
    const d = new Uint8Array(8 + 1 + 8 + 32);
    d.set(disc, 0);
    d[8] = 255;
    new DataView(d.buffer).setBigUint64(9, amount, true);
    return bs58.encode(d);
  };
  const ix = (programId: string, accounts: string[], data = '', innerInstructions: Array<{ programId: string; accounts: string[]; data: string }> = []) => ({ programId, accounts, data, innerInstructions });
  const tx = (instructions: unknown[], transactionError: { error: string } | null = null) => ({ instructions, transactionError } as unknown as EnhancedTransaction);

  it('reads the amount from a claim instruction whose PDA is followed by the vote account — both account layouts, top-level or inner', () => {
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, 'MerkleCfg', CLAIM, VOTE, 'Payer', SYS], claimData(7n))]), CLAIM, VOTE)).toBe(7n);
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, CLAIM, VOTE, 'Payer', SYS], claimData(7n))]), CLAIM, VOTE)).toBe(7n);
    expect(tipClaimAmount(tx([ix('Router11', ['x'], 'abc', [{ programId: JITO_TIP_DISTRIBUTION_PROGRAM, accounts: ['Cfg', TDA, CLAIM, VOTE, 'Payer', SYS], data: claimData(9n) }])]), CLAIM, VOTE)).toBe(9n);
  });

  it('decodes the real epoch-1054 claim: a Router crank CPI, 9.249 SOL to the vote account', () => {
    const [real] = JSON.parse(readFileSync(join(here, 'fixtures', 'jito-claim-epoch-1054.json'), 'utf-8')) as EnhancedTransaction[];
    expect(tipClaimAmount(real!, CLAIM, VOTE)).toBe(9_249_050_869n);
    expect(real!.accountData.find((a) => a.account === VOTE)!.nativeBalanceChange).toBe(9_249_050_869);
    // The crank, not the validator, pays; Helius lists only the ClaimStatus rent as a nativeTransfer.
    expect(real!.nativeTransfers.map((t) => t.toUserAccount)).toEqual([CLAIM]);
  });

  it('rejects txs that only mention the PDA, name another claimant, use another program or discriminator, or failed', () => {
    expect(tipClaimAmount(tx([ix(SYS, [CLAIM, VOTE], claimData(7n))]), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, CLAIM, IDENT, 'Payer', SYS], claimData(7n))]), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, 'OtherClaim', VOTE, 'Payer', SYS], claimData(7n))]), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, CLAIM, VOTE, 'Payer', SYS], claimData(7n, [1, 2, 3, 4, 5, 6, 7, 8]))]), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, CLAIM, VOTE, 'Payer', SYS], 'not-base58-!!')]), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([ix(JITO_TIP_DISTRIBUTION_PROGRAM, ['Cfg', TDA, CLAIM, VOTE, 'Payer', SYS], claimData(7n))], { error: 'x' }), CLAIM, VOTE)).toBeNull();
    expect(tipClaimAmount(tx([]), CLAIM, VOTE)).toBeNull();
  });
});

describe('blockTimeNear', () => {
  it('finds the first produced block after a long skipped run (epoch 412 start: next block 24 slots later)', async () => {
    const start = 177_984_000;
    const rpc = { getBlockTime: async (s: number) => (s >= start + 24 ? 1_669_000_000 : null) } as unknown as ValidatorRpc;
    expect(await blockTimeNear(rpc, start)).toBe(1_669_000_000);
  });
});
