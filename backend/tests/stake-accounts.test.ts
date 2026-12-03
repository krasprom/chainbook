import { describe, it, expect, beforeEach } from 'vitest';
import bs58 from 'bs58';
import {
  getStakeAccounts,
  _resetStakeCacheForTests,
} from '../src/adapters/stake-accounts.js';

const ADDR = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const VOTER = 'GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ'; // example voter
const SOMEONE = '5tzFkiKscXHK5ZXCGbXbH4PJJjmpAj7yjt4hN8Hp7zqU';
const U64_MAX = 0xffffffffffffffffn;

function encodeStakeAccount(opts: {
  voter: string | null;
  withdrawer: string;
  stakeLamports?: bigint;
  activationEpoch?: bigint;
  deactivationEpoch?: bigint;
}): string {
  const buf = Buffer.alloc(200);
  // discriminant: 2 = Stake, 1 = Initialized
  buf.writeUInt32LE(opts.voter ? 2 : 1, 0);
  // rent_exempt_reserve = 2_282_880 lamports
  buf.writeBigUInt64LE(2_282_880n, 4);
  // staker pubkey at 12..44 (we set arbitrary bytes — irrelevant)
  Buffer.from(bs58.decode(SOMEONE)).copy(buf, 12);
  // withdrawer pubkey at 44..76
  Buffer.from(bs58.decode(opts.withdrawer)).copy(buf, 44);
  // lockup zeroes at 76..124
  if (opts.voter) {
    Buffer.from(bs58.decode(opts.voter)).copy(buf, 124);
    buf.writeBigUInt64LE(opts.stakeLamports ?? 1_000_000_000n, 156);
    buf.writeBigUInt64LE(opts.activationEpoch ?? 700n, 164);
    buf.writeBigUInt64LE(opts.deactivationEpoch ?? U64_MAX, 172);
  }
  return buf.toString('base64');
}

function makeRpc(stakeAccounts: { pubkey: string; data: string; lamports: number }[]) {
  let calls = 0;
  const f = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    calls++;
    const body = JSON.parse((init?.body as string) ?? '{}') as { method: string };
    if (body.method === 'getEpochInfo') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { epoch: 800 } }),
        { status: 200 },
      );
    }
    if (body.method === 'getProgramAccounts') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0', id: 1,
          result: stakeAccounts.map((s) => ({
            pubkey: s.pubkey,
            account: { data: [s.data, 'base64'], lamports: s.lamports },
          })),
        }),
        { status: 200 },
      );
    }
    return new Response('null', { status: 200 });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

beforeEach(() => _resetStakeCacheForTests());

describe('getStakeAccounts', () => {
  it('parses an active stake account', async () => {
    const m = makeRpc([{
      pubkey: 'StakeAcc1111111111111111111111111111111111',
      data: encodeStakeAccount({
        voter: VOTER, withdrawer: ADDR,
        stakeLamports: 12_300_000_000n,    // 12.3 SOL
        activationEpoch: 700n, deactivationEpoch: U64_MAX,
      }),
      lamports: 12_300_000_000 + 2_282_880,
    }]);
    const out = await getStakeAccounts(ADDR, { fetchImpl: m.f, now: () => 0 });
    expect(out).toHaveLength(1);
    expect(out[0]!.voter).toBe(VOTER);
    expect(out[0]!.withdrawer).toBe(ADDR);
    expect(out[0]!.stakeLamports).toBe(12_300_000_000n);
    expect(out[0]!.state).toBe('active');
  });

  it('classifies activating / deactivating / inactive correctly', async () => {
    const m = makeRpc([
      { pubkey: 'A1', data: encodeStakeAccount({ voter: VOTER, withdrawer: ADDR, activationEpoch: 800n, deactivationEpoch: U64_MAX }), lamports: 1e9 },
      { pubkey: 'A2', data: encodeStakeAccount({ voter: VOTER, withdrawer: ADDR, activationEpoch: 700n, deactivationEpoch: 800n }), lamports: 1e9 },
      { pubkey: 'A3', data: encodeStakeAccount({ voter: VOTER, withdrawer: ADDR, activationEpoch: 700n, deactivationEpoch: 750n }), lamports: 1e9 },
    ]);
    const out = await getStakeAccounts(ADDR, { fetchImpl: m.f, now: () => 0 });
    const byPubkey = new Map(out.map((s) => [s.pubkey, s.state]));
    // current epoch = 800 in mock
    expect(byPubkey.get('A1')).toBe('activating');    // activation_epoch === current
    expect(byPubkey.get('A2')).toBe('deactivating');  // deactivation_epoch === current
    expect(byPubkey.get('A3')).toBe('inactive');      // deactivation_epoch < current
  });

  it('returns "undelegated" for Initialized (state=1) accounts', async () => {
    const m = makeRpc([{
      pubkey: 'U1',
      data: encodeStakeAccount({ voter: null, withdrawer: ADDR }),
      lamports: 2_282_880,
    }]);
    const out = await getStakeAccounts(ADDR, { fetchImpl: m.f, now: () => 0 });
    expect(out).toHaveLength(1);
    expect(out[0]!.voter).toBeNull();
    expect(out[0]!.state).toBe('undelegated');
  });

  it('caches results for 60s', async () => {
    const m = makeRpc([{
      pubkey: 'A1',
      data: encodeStakeAccount({ voter: VOTER, withdrawer: ADDR }),
      lamports: 1e9,
    }]);
    await getStakeAccounts(ADDR, { fetchImpl: m.f, now: () => 0 });
    const after1 = m.calls;
    await getStakeAccounts(ADDR, { fetchImpl: m.f, now: () => 30_000 });
    expect(m.calls).toBe(after1);   // cached
  });

  it('returns [] on RPC failure', async () => {
    const f = (async () => { throw new Error('net'); }) as unknown as typeof fetch;
    const out = await getStakeAccounts(ADDR, { fetchImpl: f, now: () => 0 });
    expect(out).toEqual([]);
  });
});
