import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import {
  checkWalletEligibility,
  _resetValidatorCacheForTests,
} from '../src/services/wallet-import-guard.js';

// setup.ts defaults the guard to disabled so unrelated wallet-creation
// tests don't reach for Helius RPC. Re-enable it here — we're testing
// the guard itself, with mocked fetch.
const prev = process.env['WALLET_IMPORT_GUARD_ENABLED'];
process.env['WALLET_IMPORT_GUARD_ENABLED'] = 'true';
afterAll(() => {
  if (prev === undefined) delete process.env['WALLET_IMPORT_GUARD_ENABLED'];
  else process.env['WALLET_IMPORT_GUARD_ENABLED'] = prev;
});

const NORMAL_ADDR = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const VOTE_ADDR = 'CertusDeBmqN8ZawdkxK5kFGMwBXdudvWHYwtNgNhvLu';
const IDENTITY_ADDR = 'Certusm1sa411sMpV9FPqU5dXAYhmmhygvxJ23S6hJ24';

interface RpcResponse {
  method: string;
  result?: unknown;
  status?: number;
  throw?: boolean;
  rpcError?: { message?: string };
}

function makeRpc(responses: RpcResponse[]) {
  const calls: string[] = [];
  const f = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as { method: string };
    calls.push(body.method);
    const match = responses.find((r) => r.method === body.method);
    if (!match) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (match.throw) throw new Error('network');
    const status = match.status ?? 200;
    if (status >= 400) return new Response('upstream error', { status });
    const payload: { jsonrpc: '2.0'; id: 1; result?: unknown; error?: unknown } = {
      jsonrpc: '2.0',
      id: 1,
    };
    if (match.rpcError) payload.error = match.rpcError;
    else payload.result = match.result;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

function voteAccounts(
  current: { votePubkey: string; nodePubkey: string }[],
  delinquent: { votePubkey: string; nodePubkey: string }[] = [],
) {
  return { method: 'getVoteAccounts' as const, result: { current, delinquent } };
}

function signatures(count: number, firstBlockTime: number, span: number) {
  // Newest first (matches getSignaturesForAddress real shape).
  const step = count > 1 ? span / (count - 1) : 0;
  const arr = Array.from({ length: count }, (_, i) => ({
    signature: `sig-${i}`,
    blockTime: Math.floor(firstBlockTime - i * step),
  }));
  return { method: 'getSignaturesForAddress' as const, result: arr };
}

beforeEach(() => _resetValidatorCacheForTests());

describe('checkWalletEligibility — validator detection', () => {
  it('rejects vote accounts', async () => {
    const m = makeRpc([
      voteAccounts([{ votePubkey: VOTE_ADDR, nodePubkey: IDENTITY_ADDR }]),
    ]);
    const out = await checkWalletEligibility(VOTE_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: false, reason: 'validator', validator: { vote: VOTE_ADDR, identity: IDENTITY_ADDR } });
  });

  it('rejects identity accounts (nodePubkey)', async () => {
    const m = makeRpc([
      voteAccounts([{ votePubkey: VOTE_ADDR, nodePubkey: IDENTITY_ADDR }]),
    ]);
    const out = await checkWalletEligibility(IDENTITY_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: false, reason: 'validator', validator: { vote: VOTE_ADDR, identity: IDENTITY_ADDR } });
  });

  it('includes delinquent validators', async () => {
    const m = makeRpc([
      voteAccounts(
        [],
        [{ votePubkey: VOTE_ADDR, nodePubkey: IDENTITY_ADDR }],
      ),
    ]);
    const out = await checkWalletEligibility(VOTE_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: false, reason: 'validator', validator: { vote: VOTE_ADDR, identity: IDENTITY_ADDR } });
  });

  it('caches getVoteAccounts for 1h across calls', async () => {
    const m = makeRpc([
      voteAccounts([{ votePubkey: VOTE_ADDR, nodePubkey: IDENTITY_ADDR }]),
      signatures(10, 1_000_000, 0),
    ]);
    await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 60 * 60 * 1000 - 1, // just inside TTL
    });
    expect(m.calls.filter((c) => c === 'getVoteAccounts').length).toBe(1);
  });

  it('refreshes validator cache after TTL', async () => {
    const m = makeRpc([
      voteAccounts([{ votePubkey: VOTE_ADDR, nodePubkey: IDENTITY_ADDR }]),
      signatures(10, 1_000_000, 0),
    ]);
    await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 60 * 60 * 1000 + 1,
    });
    expect(m.calls.filter((c) => c === 'getVoteAccounts').length).toBe(2);
  });
});

describe('checkWalletEligibility — density heuristic', () => {
  it('passes wallets with < 1000 signatures regardless of span', async () => {
    const m = makeRpc([
      voteAccounts([]),
      signatures(500, 1_000_000, 60), // 500 tx in 1 minute — would be HFT but too short history
    ]);
    const out = await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: true });
  });

  it('rejects when 1000 signatures span less than 6h', async () => {
    const oneHour = 60 * 60;
    const m = makeRpc([
      voteAccounts([]),
      signatures(1000, 1_000_000, oneHour), // 1000 tx in 1h
    ]);
    const out = await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('high_frequency');
    expect(out.details?.txCount).toBe(1000);
    expect(out.details?.spanSeconds).toBe(oneHour);
  });

  it('passes when 1000 signatures span ≥ 6h', async () => {
    const twelveHours = 12 * 60 * 60;
    const m = makeRpc([
      voteAccounts([]),
      signatures(1000, 1_000_000, twelveHours),
    ]);
    const out = await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: true });
  });

  it('passes when blockTimes are missing (RPC anomaly, do not punish user)', async () => {
    const arr = Array.from({ length: 1000 }, (_, i) => ({
      signature: `sig-${i}`,
      blockTime: null,
    }));
    const m = makeRpc([
      voteAccounts([]),
      { method: 'getSignaturesForAddress', result: arr },
    ]);
    const out = await checkWalletEligibility(NORMAL_ADDR, {
      fetchImpl: m.f,
      rpcUrl: 'http://test',
      now: () => 0,
    });
    expect(out).toEqual({ ok: true });
  });
});

describe('checkWalletEligibility — fail-closed', () => {
  it('throws when getVoteAccounts network-errors', async () => {
    const m = makeRpc([{ method: 'getVoteAccounts', throw: true }]);
    await expect(
      checkWalletEligibility(NORMAL_ADDR, {
        fetchImpl: m.f,
        rpcUrl: 'http://test',
        now: () => 0,
      }),
    ).rejects.toThrow();
  });

  it('throws when getVoteAccounts returns HTTP 500', async () => {
    const m = makeRpc([{ method: 'getVoteAccounts', status: 500 }]);
    await expect(
      checkWalletEligibility(NORMAL_ADDR, {
        fetchImpl: m.f,
        rpcUrl: 'http://test',
        now: () => 0,
      }),
    ).rejects.toThrow();
  });

  it('throws when getSignaturesForAddress returns JSON-RPC error', async () => {
    const m = makeRpc([
      voteAccounts([]),
      { method: 'getSignaturesForAddress', rpcError: { message: 'rate limited' } },
    ]);
    await expect(
      checkWalletEligibility(NORMAL_ADDR, {
        fetchImpl: m.f,
        rpcUrl: 'http://test',
        now: () => 0,
      }),
    ).rejects.toThrow();
  });
});
