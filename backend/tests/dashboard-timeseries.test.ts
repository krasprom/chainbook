import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { getTimeseries } from '../src/services/dashboard.js';
import { _resetOnchainBalanceCacheForTests } from '../src/adapters/onchain-balances.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
// Non-stable test mint — stables in dashboard.ts override DB priceUsd to
// $1.00, so tests that need non-1.00 prices must use a custom mint that
// isn't on the stable list.
const TOK = 'TokTimeseriesTest11111111111111111111111111';

let userId = '';
let walletId = '';

async function seedUser() {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: 'ts@example.com', passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'A', label: 'A', color: 'slate' })
    .returning();
  walletId = w!.id;
}

async function tx(
  amount: string,
  direction: 'in' | 'out',
  when: string,
  priceUsd?: string,
  slot?: number,
  mint: string = USDC,
) {
  await getDb().insert(transfers).values({
    userId,
    walletId,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date(when),
    direction,
    fromAddress: 'X',
    toAddress: 'Y',
    mint,
    symbol: mint === USDC ? 'USDC' : 'TOK',
    amount,
    amountRaw: amount,
    decimals: 6,
    type: 'TRANSFER',
    priceUsd: priceUsd ?? null,
    blockchain: 'solana',
    source: 'manual',
    rawData: slot !== undefined ? { slot } : null,
  });
}

beforeEach(async () => {
  _resetOnchainBalanceCacheForTests();
  await setupTestDb();
  await seedUser();
});

/** Mock RPC that pretends the wallet currently holds the given USDC amount. */
function rpcWithUsdcBalance(usdcUnits: number): typeof fetch {
  return (async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse((init?.body as string) ?? '{}') as {
      method: string;
      params?: unknown[];
    };
    let result: unknown = null;
    if (body.method === 'getBalance') {
      result = { value: 0 };
    } else if (body.method === 'getTokenAccountsByOwner') {
      const programId = (body.params?.[1] as { programId?: string } | undefined)?.programId;
      if (programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') {
        result = {
          value: [{
            account: { data: { parsed: { info: {
              mint: USDC,
              tokenAmount: { uiAmount: usdcUnits, decimals: 6, amount: String(usdcUnits * 1_000_000) },
            } } } },
          }],
        };
      } else {
        result = { value: [] };
      }
    }
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
}

describe('getTimeseries (metric=holdings)', () => {
  it('returns cumulative balance points per bucket', async () => {
    await tx('10', 'in',  '2026-04-01T10:00:00Z', '1.00');
    await tx('3',  'out', '2026-04-02T10:00:00Z', '1.00');
    await tx('5',  'in',  '2026-04-03T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-04T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    const balances = series.points.map((p) => Number(p.units));
    expect(balances).toEqual([10, 7, 12]);
    expect(r.granularity).toBe('day');
  });

  it('honours opening balance for short ranges', async () => {
    await tx('100', 'in', '2026-01-01T00:00:00Z', '1.00');     // pre-range
    await tx('5',   'in', '2026-04-02T00:00:00Z', '1.00');     // in range
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    // Last bucket should reflect opening (100) + flow in range (5) = 105.
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(105);
  });

  it('chooses granularity by range for fixed-window cases', async () => {
    const cases: Array<['30D'|'3M'|'9M'|'1Y', 'day'|'week'|'month']> = [
      ['30D', 'day'], ['3M', 'day'], ['9M', 'week'], ['1Y', 'week'],
    ];
    for (const [range, expected] of cases) {
      const r = await getTimeseries(userId, {
        metric: 'holdings',
        range,
        mints: [USDC],
        now: new Date('2026-04-01T00:00:00Z'),
      });
      expect(r.granularity, `range=${range}`).toBe(expected);
    }
  });

  it('respects an explicit dateFrom/dateTo window', async () => {
    await tx('1', 'in', '2026-01-15T00:00:00Z', '1.00');     // before window
    await tx('5', 'in', '2026-04-10T10:00:00Z', '1.00');     // inside
    await tx('3', 'in', '2026-04-12T10:00:00Z', '1.00');     // inside
    await tx('7', 'in', '2026-05-01T00:00:00Z', '1.00');     // after window
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: 'ALL',
      dateFrom: new Date('2026-04-01T00:00:00Z'),
      dateTo:   new Date('2026-04-20T00:00:00Z'),
      mints: [USDC],
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    // Two buckets in window.
    expect(points.length).toBe(2);
    // Granularity adapted to span (~19 days → day).
    expect(r.granularity).toBe('day');
    expect(r.range.from).toBe('2026-04-01T00:00:00.000Z');
    expect(r.range.to).toBe('2026-04-20T00:00:00.000Z');
  });

  it('user-supplied granularity overrides the range rule', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',          // would default to 'day'
      granularity: 'month',  // user override
      mints: [USDC],
      now: new Date('2026-04-15T00:00:00Z'),
    });
    expect(r.granularity).toBe('month');
  });

  it('ALL with no data falls back to day granularity', async () => {
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: 'ALL',
      mints: [USDC],
      now: new Date('2026-04-01T00:00:00Z'),
    });
    expect(r.granularity).toBe('day');
  });

  it('ALL adapts granularity to actual data span', async () => {
    // Young wallet: 60 days of history → day granularity.
    await tx('10', 'in', '2026-02-01T00:00:00Z', '1.00');
    let r = await getTimeseries(userId, {
      metric: 'holdings',
      range: 'ALL',
      mints: [USDC],
      now: new Date('2026-04-01T00:00:00Z'),
    });
    expect(r.granularity).toBe('day');

    // 6-month-old wallet → week granularity.
    await tx('10', 'in', '2025-10-01T00:00:00Z', '1.00');
    r = await getTimeseries(userId, {
      metric: 'holdings',
      range: 'ALL',
      mints: [USDC],
      now: new Date('2026-04-01T00:00:00Z'),
    });
    expect(r.granularity).toBe('week');

    // 2-year-old wallet → month granularity.
    await tx('10', 'in', '2024-04-01T00:00:00Z', '1.00');
    r = await getTimeseries(userId, {
      metric: 'holdings',
      range: 'ALL',
      mints: [USDC],
      now: new Date('2026-04-01T00:00:00Z'),
    });
    expect(r.granularity).toBe('month');
  });

  it('multiplies units × last-observed price for valueUsd, with carry-forward', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z', '2.00', undefined, TOK); // bucket #1
    await tx('5',  'in', '2026-04-02T10:00:00Z', undefined, undefined, TOK); // bucket #2, no price → carry 2.00
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [TOK],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === TOK)!;
    expect(series.points[0]!.usd).toBeCloseTo(20);   // 10 × 2.00
    expect(series.points[1]!.usd).toBeCloseTo(30);   // 15 × 2.00 (carry)
  });

  it('returns startUsd, endUsd, deltaUsd, deltaPct in totals', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z', '2.00', undefined, TOK);
    await tx('10', 'in', '2026-04-02T10:00:00Z', '2.00', undefined, TOK);
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [TOK],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    expect(r.totals.startUsd).toBeCloseTo(20);
    expect(r.totals.endUsd).toBeCloseTo(40);
    expect(r.totals.deltaUsd).toBeCloseTo(20);
    expect(r.totals.deltaPct).toBeCloseTo(100);
  });
});

describe('getTimeseries (metric=netflow)', () => {
  it('returns signed bucket deltas (positive on inflow, negative on outflow)', async () => {
    await tx('10', 'in',  '2026-04-01T10:00:00Z', '1.00');
    await tx('4',  'out', '2026-04-02T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    expect(Number(points[0]!.units)).toBeCloseTo(10);
    expect(Number(points[1]!.units)).toBeCloseTo(-4);
    expect(points[0]!.usd).toBeCloseTo(10);
    expect(points[1]!.usd).toBeCloseTo(-4);
  });

  it('does not apply opening balance to netflow points', async () => {
    await tx('100', 'in', '2026-01-01T00:00:00Z', '1.00'); // pre-range
    await tx('5',   'in', '2026-04-02T00:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    expect(Number(points.at(-1)!.units)).toBeCloseTo(5);
  });

  it('skips USD when non-stable transfer has no priceUsd', async () => {
    // Stable mints get an effective $1.00 even with NULL DB priceUsd —
    // see effectivePrice. This test exercises the truly-unpriced path
    // with a non-stable mint.
    await tx('10', 'in', '2026-04-01T10:00:00Z', undefined, undefined, TOK);
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [TOK],
      now: new Date('2026-04-02T00:00:00Z'),
    });
    const point = r.series.find((s) => s.mint === TOK)!.points[0]!;
    expect(Number(point.units)).toBe(10);
    expect(point.usd).toBeNull();
  });
});

describe('getTimeseries anchor on on-chain balance', () => {
  it('anchors the last holdings point on the on-chain balance, even when DB history is truncated (pagination cap simulation)', async () => {
    // Simulate pagination cap: real wallet had 100 USDC inflow, 30 USDC out;
    // current on-chain balance is 70 USDC. Our DB only has the OUT leg
    // (the original inflow was beyond SYNC_MAX_PAGES).
    await tx('30', 'out', '2026-04-15T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-20T00:00:00Z'),
      balanceOpts: { fetchImpl: rpcWithUsdcBalance(70), now: () => 0 },
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(70);
    expect(Number(series.points[0]!.units)).toBeGreaterThanOrEqual(70);
  });

  it('keeps absolute balance non-negative when only an OUT leg is recorded', async () => {
    // Pure pagination-cap symptom: only outflow in DB, real balance still positive.
    await tx('50', 'out', '2026-04-10T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-15T00:00:00Z'),
      balanceOpts: { fetchImpl: rpcWithUsdcBalance(20), now: () => 0 },
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    for (const p of series.points) {
      expect(Number(p.units)).toBeGreaterThanOrEqual(0);
    }
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(20);
  });

  it('clamps mid-period dips to zero when DB has mixed legs with a missed inflow', async () => {
    // Real history (only the first leg is missing from DB):
    //   +100 (pre), +5, −100, +90, −5  → real B_now = 90
    // DB has only:   +5, −100, +90, −5 → DB total flow = −10
    // trueOpening = B_now − DB_flow = 90 − (−10) = 100
    // Naive reconstruction by bucket: 100, 105, 5, 95, 90.
    //   …but if buckets are ordered chronologically with the −100 hitting
    //   before the +90 we'd cross zero. Force that ordering:
    //   pre-range +5 lifts opening, then in-range −100 drives it negative
    //   before +90 recovers and −5 lands us at the anchor.
    await tx('5',   'in',  '2026-04-01T10:00:00Z', '1.00'); // pre-range, lifts opening
    await tx('100', 'out', '2026-04-10T10:00:00Z', '1.00'); // in-range; would dip below zero
    await tx('90',  'in',  '2026-04-12T10:00:00Z', '1.00');
    await tx('5',   'out', '2026-04-14T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-15T00:00:00Z'),
      balanceOpts: { fetchImpl: rpcWithUsdcBalance(90), now: () => 0 },
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    for (const p of series.points) {
      expect(Number(p.units)).toBeGreaterThanOrEqual(0);
      if (p.usd !== null) expect(p.usd).toBeGreaterThanOrEqual(0);
    }
    // Right edge still anchors on the on-chain balance.
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(90);
  });

  it('exposes Solana mainnet epoch range per bucket from rawData.slot', async () => {
    // Mainnet-beta has no warmup: epoch = floor(slot / 432_000), see
    // lib/solana-epoch.ts (the old 524_256-offset math was the off-by-13 bug).
    // Epoch 700 first slot: 700 * 432_000 = 302_400_000
    // Epoch 700 mid:        302_400_000 + 100_000 = 302_500_000 (still 700)
    // Epoch 701 first slot: 701 * 432_000 = 302_832_000
    await tx('5', 'in', '2026-04-01T10:00:00Z', '1.00', 302_400_000);
    await tx('5', 'in', '2026-04-01T11:00:00Z', '1.00', 302_500_000);
    await tx('5', 'in', '2026-04-02T10:00:00Z', '1.00', 302_832_000);
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    // First bucket has two transfers in epoch 700 → from=to=700.
    expect(points[0]!.epochs).toEqual({ from: 700, to: 700 });
    // Second bucket has one transfer in epoch 701 → from=to=701.
    expect(points[1]!.epochs).toEqual({ from: 701, to: 701 });
  });

  it('returns null epochs when transfers have no slot in rawData', async () => {
    await tx('5', 'in', '2026-04-01T10:00:00Z', '1.00');  // no slot
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-02T00:00:00Z'),
    });
    expect(r.series[0]!.points[0]!.epochs).toBeNull();
  });

  it('falls back to DB-computed opening when RPC returns nothing for the mint', async () => {
    // RPC returns 0 USDC (mint not held now), but DB shows pre-range +100 and in-range +5.
    await tx('100', 'in', '2026-01-01T00:00:00Z', '1.00'); // pre-range
    await tx('5',   'in', '2026-04-02T00:00:00Z', '1.00'); // in-range
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
      balanceOpts: { fetchImpl: rpcWithUsdcBalance(0), now: () => 0 },
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    // RPC said 0 for USDC → no anchor → fallback opening = 100 → last = 105.
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(105);
  });
});
