import { describe, it, expect, beforeEach } from 'vitest';
import {
  getWalletBalances,
  _resetOnchainBalanceCacheForTests,
} from '../src/adapters/onchain-balances.js';

const SOL_MARKER = 'So11111111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ADDR = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';

interface RpcCall { method: string; programId?: string }

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function makeRpc(responses: { method: string; programId?: string; result: unknown }[]) {
  let calls: RpcCall[] = [];
  const f = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as {
      method: string;
      params?: unknown[];
    };
    const programId =
      body.method === 'getTokenAccountsByOwner'
        ? ((body.params?.[1] as { programId?: string } | undefined)?.programId)
        : undefined;
    calls.push({ method: body.method, programId });
    const matching =
      responses.find(
        (r) => r.method === body.method && (r.programId === undefined || r.programId === programId),
      );
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: matching?.result ?? { value: [] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

beforeEach(() => _resetOnchainBalanceCacheForTests());

describe('getWalletBalances', () => {
  it('returns native SOL keyed by 43-char SOL marker, in SOL units', async () => {
    const m = makeRpc([
      { method: 'getBalance', result: { value: 5_500_000_000 } }, // 5.5 SOL
      { method: 'getTokenAccountsByOwner', result: { value: [] } },
    ]);
    const out = await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 0 });
    expect(out.get(SOL_MARKER)).toBeCloseTo(5.5);
  });

  it('returns SPL token balances summed across ATAs per mint', async () => {
    const tokenAccount = (mint: string, ui: number) => ({
      account: { data: { parsed: { info: {
        mint, tokenAmount: { uiAmount: ui, decimals: 6, amount: String(ui * 1_000_000) },
      } } } },
    });
    const m = makeRpc([
      { method: 'getBalance', result: { value: 0 } },
      { method: 'getTokenAccountsByOwner', programId: TOKEN_PROGRAM, result: { value: [
        tokenAccount(USDC, 50),
        tokenAccount(USDC, 30), // second ATA, same mint
      ] } },
    ]);
    const out = await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 0 });
    expect(out.get(USDC)).toBeCloseTo(80);
  });

  it('skips zero balances', async () => {
    const m = makeRpc([
      { method: 'getBalance', result: { value: 0 } },
      { method: 'getTokenAccountsByOwner', programId: TOKEN_PROGRAM, result: { value: [{
        account: { data: { parsed: { info: { mint: USDC, tokenAmount: {
          uiAmount: 0, decimals: 6, amount: '0',
        } } } } },
      }] } },
    ]);
    const out = await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 0 });
    expect(out.size).toBe(0);
  });

  it('caches for 30 seconds', async () => {
    const m = makeRpc([
      { method: 'getBalance', result: { value: 1_000_000_000 } },
      { method: 'getTokenAccountsByOwner', result: { value: [] } },
    ]);
    await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 0 });
    const callsAfterFirst = m.calls.length;
    await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 10_000 });
    expect(m.calls.length).toBe(callsAfterFirst); // served from cache
  });

  it('refetches after TTL', async () => {
    const m = makeRpc([
      { method: 'getBalance', result: { value: 1_000_000_000 } },
      { method: 'getTokenAccountsByOwner', result: { value: [] } },
    ]);
    await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 0 });
    const callsAfterFirst = m.calls.length;
    await getWalletBalances(ADDR, { fetchImpl: m.f, now: () => 60_000 });
    expect(m.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('returns null on RPC failure so callers can distinguish from a truly-empty wallet', async () => {
    const f = (async () => { throw new Error('network'); }) as unknown as typeof fetch;
    const out = await getWalletBalances(ADDR, { fetchImpl: f, now: () => 0 });
    expect(out).toBeNull();
  });
});
