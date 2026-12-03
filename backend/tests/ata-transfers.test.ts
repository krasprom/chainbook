import { describe, it, expect } from 'vitest';
import { discoverNewAtaSigs } from '../src/adapters/ata-transfers.js';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

interface RpcCall { method: string; params: unknown[] }

/**
 * Minimal RPC mock that scripts canned responses for
 * `getTokenAccountsByOwner` (per programId) and
 * `getSignaturesForAddress` (per ATA pubkey). Honors the `until` param the
 * cursor path passes: returns only sigs ABOVE the `until` sig (sigs are listed
 * newest→oldest, so "above" = before `until` in the array).
 */
function rpcMock(
  atasByProgram: Record<string, string[]>,
  sigsByAta: Record<string, Array<{ signature: string; err?: unknown }>>,
): { fetch: typeof fetch; calls: RpcCall[] } {
  const calls: RpcCall[] = [];
  const f = (async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as RpcCall;
    calls.push(body);
    let result: unknown = null;
    if (body.method === 'getTokenAccountsByOwner') {
      const programId = (body.params[1] as { programId: string }).programId;
      const atas = atasByProgram[programId] ?? [];
      result = { value: atas.map((pubkey) => ({ pubkey })) };
    } else if (body.method === 'getSignaturesForAddress') {
      const ata = body.params[0] as string;
      const opts = (body.params[1] ?? {}) as { until?: string };
      let sigs = sigsByAta[ata] ?? [];
      if (opts.until) {
        const idx = sigs.findIndex((s) => s.signature === opts.until);
        if (idx >= 0) sigs = sigs.slice(0, idx); // strictly newer than `until`
      }
      result = sigs.map((s) => ({
        signature: s.signature, err: s.err ?? null, blockTime: 1700000000,
      }));
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe('discoverNewAtaSigs', () => {
  it('returns sigs from each owned ATA, skipping ones already in DB but continuing past them', async () => {
    // Critical: we must NOT short-circuit on a known sig. ATA histories
    // routinely interleave wallet-root-visible sigs (in DB) with older
    // ATA-only sigs (not yet in DB). Stopping early misses the gap.
    const { fetch: f } = rpcMock(
      { [TOKEN_PROGRAM]: ['ataA', 'ataB'], [TOKEN_2022]: [] },
      {
        ataA: [{ signature: 'sigA1' }, { signature: 'sigA2' }],
        ataB: [{ signature: 'sigB1' }, { signature: 'KNOWN' }, { signature: 'sigB-after-known' }],
      },
    );
    const known = new Set(['KNOWN']);
    const out = await discoverNewAtaSigs('owner', known, {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
    });
    expect(out.signatures.sort()).toEqual(['sigA1', 'sigA2', 'sigB1', 'sigB-after-known'].sort());
    // Complete walks record each ATA's newest sig as the new high-water mark.
    expect(out.cursors.get('ataA')).toBe('sigA1');
    expect(out.cursors.get('ataB')).toBe('sigB1');
  });

  it('skips signatures with err set (failed transactions)', async () => {
    const { fetch: f } = rpcMock(
      { [TOKEN_PROGRAM]: ['ata'], [TOKEN_2022]: [] },
      {
        ata: [
          { signature: 'good1' },
          { signature: 'failed', err: { InstructionError: [0, 'Custom'] } },
          { signature: 'good2' },
        ],
      },
    );
    const out = await discoverNewAtaSigs('owner', new Set(), {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
    });
    expect(out.signatures.sort()).toEqual(['good1', 'good2'].sort());
  });

  it('queries both Token + Token-2022 program ATAs', async () => {
    const { fetch: f, calls } = rpcMock(
      { [TOKEN_PROGRAM]: ['ataLegacy'], [TOKEN_2022]: ['ata2022'] },
      { ataLegacy: [{ signature: 'L1' }], ata2022: [{ signature: 'T22-1' }] },
    );
    const out = await discoverNewAtaSigs('owner', new Set(), {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
    });
    expect(out.signatures.sort()).toEqual(['L1', 'T22-1'].sort());
    const programs = calls
      .filter((c) => c.method === 'getTokenAccountsByOwner')
      .map((c) => (c.params[1] as { programId: string }).programId);
    expect(programs).toContain(TOKEN_PROGRAM);
    expect(programs).toContain(TOKEN_2022);
  });

  it('returns no sigs when the wallet owns no ATAs', async () => {
    const { fetch: f } = rpcMock({ [TOKEN_PROGRAM]: [], [TOKEN_2022]: [] }, {});
    const out = await discoverNewAtaSigs('owner', new Set(), {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
    });
    expect(out.signatures).toEqual([]);
    expect(out.cursors.size).toBe(0);
  });

  it('with a cursor, the `until` param limits the walk to sigs newer than the high-water mark', async () => {
    // ataA history newest→oldest: [new2, new1, hwm, old1]. Cursor = 'hwm'.
    const { fetch: f, calls } = rpcMock(
      { [TOKEN_PROGRAM]: ['ataA'], [TOKEN_2022]: [] },
      { ataA: [{ signature: 'new2' }, { signature: 'new1' }, { signature: 'hwm' }, { signature: 'old1' }] },
    );
    const out = await discoverNewAtaSigs('owner', new Set(), {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
      cursors: new Map([['ataA', 'hwm']]),
    });
    // Only sigs above the mark come back; 'hwm' and 'old1' are not re-walked.
    expect(out.signatures.sort()).toEqual(['new1', 'new2'].sort());
    // New high-water mark = the new newest sig.
    expect(out.cursors.get('ataA')).toBe('new2');
    // The RPC was actually given the `until` param.
    const sigCall = calls.find((c) => c.method === 'getSignaturesForAddress');
    expect((sigCall!.params[1] as { until?: string }).until).toBe('hwm');
  });

  it('does not advance the cursor when nothing new is found (no first page)', async () => {
    // All history is at-or-below the mark → `until` yields an empty page.
    const { fetch: f } = rpcMock(
      { [TOKEN_PROGRAM]: ['ataA'], [TOKEN_2022]: [] },
      { ataA: [{ signature: 'hwm' }, { signature: 'old1' }] },
    );
    const out = await discoverNewAtaSigs('owner', new Set(), {
      rpcUrl: 'https://rpc.test/',
      fetchImpl: f,
      cursors: new Map([['ataA', 'hwm']]),
    });
    expect(out.signatures).toEqual([]);
    // No new sigs → no new mark recorded; the caller keeps the existing cursor.
    expect(out.cursors.has('ataA')).toBe(false);
  });
});
