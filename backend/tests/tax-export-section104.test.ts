import { describe, it, expect } from 'vitest';
import { computeSection104Disposals } from '../src/services/tax-export/section104.js';
import { nettedGroups } from '../src/services/tax-export/netting.js';
import { filterForInventory, type CostBasisOpts } from '../src/services/tax-export/cost-basis.js';
import type { LedgerRow } from '../src/services/tax-export/extract.js';

const SOL = 'So11111111111111111111111111111111111111111';
const D = 9;
function sol(n: string): string { return BigInt(Math.round(Number(n) * 1e9)).toString(); }

function row(o: Partial<LedgerRow>): LedgerRow {
  return { signature: 's', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in',
    fromAddress: 'EXT', toAddress: 'EXT', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: sol('1'),
    priceUsd: '100', decimals: D, walletId: 'wA', type: 'TRANSFER', isSpam: false, isBlocked: false,
    visible: true, isRentOverhead: false, ...o };
}
// UK is always per-person: feed perWallet=false netting, scope per-person.
const OPTS: CostBasisOpts = { scope: 'per-person', internalAddresses: new Set(), untrackedOut: 'migrate', untrackedIn: 'zero' };
function run(rows: LedgerRow[], opts: Partial<CostBasisOpts> = {}) {
  return computeSection104Disposals(nettedGroups(filterForInventory(rows), { perWallet: false }), { ...OPTS, ...opts });
}

describe('Section 104 — 30-day rule uses UTC calendar days, not raw ms (TAX-003)', () => {
  it('matches a rebuy 30 calendar days later even when the time-of-day pushes raw-ms past 30×24h', () => {
    // Sell at 18:00, rebuy 30 calendar days later at 20:00 → 30 days + 2h in raw
    // ms (> THIRTY_DAYS_MS) but 30 calendar days. HMRC counts calendar days, so
    // this is a bed-and-breakfast match, not a pool draw.
    const { disposals } = run([
      row({ signature: 'sell', blockTime: new Date('2025-01-01T18:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      row({ signature: 'rebuy', blockTime: new Date('2025-01-31T20:00:00Z'), direction: 'in', fromAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '200' }),
    ]);
    const line = disposals.find((d) => d.symbol === 'SOL')!;
    expect(line.matchRule).toBe('30-day');
    expect(line.basisUsd).toBe(200); // basis from the rebuy, not $0 pool underflow
  });

  it('does NOT 30-day-match a rebuy 31 calendar days later', () => {
    const { disposals } = run([
      row({ signature: 'sell', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      row({ signature: 'rebuy', blockTime: new Date('2025-02-01T00:00:00Z'), direction: 'in', fromAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '200' }),
    ]);
    const line = disposals.find((d) => d.symbol === 'SOL')!;
    expect(line.matchRule).not.toBe('30-day');
  });
});

describe('Section 104 — pool', () => {
  it('averages multiple buys into one pooled cost, sell draws from the average', () => {
    // Buy 1 SOL @ $100, buy 1 SOL @ $200 → pool 2 SOL @ avg $150. Sell 1 SOL @ $300.
    const { disposals } = run([
      row({ signature: 'b1', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'b2', blockTime: new Date('2025-02-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '200' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '300' }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ proceedsUsd: 300, basisUsd: 150, gainUsd: 150, matchRule: 'section-104' });
    // Pool disposal has no single acquisition date → acquiredAt = disposal date.
    expect(disposals[0]!.acquiredAt.getTime()).toBe(new Date('2025-06-01T00:00:00Z').getTime());
  });
});

describe('Section 104 — same-day rule', () => {
  it('matches a sell against a same-day buy at actual cost, not the pool', () => {
    // Pool has 1 SOL @ $100 (old). Same day: buy 1 SOL @ $500, sell 1 SOL @ $260.
    // Same-day rule pairs the sell with the $500 buy → basis 500, loss -240.
    // The old $100 pool lot is untouched.
    const { disposals } = run([
      row({ signature: 'old', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'buy', blockTime: new Date('2025-06-01T08:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '500' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T20:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '260' }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ proceedsUsd: 260, basisUsd: 500, gainUsd: -240, matchRule: 'same-day' });
  });

  it('matches a sell against a buy LATER the same day (sell-then-buy ordering)', () => {
    // Sell at 08:00, buy at 20:00 same day. HMRC same-day still pairs them.
    const { disposals } = run([
      row({ signature: 'sell', blockTime: new Date('2025-06-01T08:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '260' }),
      row({ signature: 'buy', blockTime: new Date('2025-06-01T20:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '500' }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ basisUsd: 500, matchRule: 'same-day' });
  });
});

describe('Section 104 — 30-day rule', () => {
  it('matches a sell against a buy within 30 days AFTER (bed & breakfast)', () => {
    // Pool has 1 SOL @ $100 (old). Sell 1 SOL @ $300, then re-buy 1 SOL @ $280
    // 10 days later. 30-day rule pairs the sell with the $280 future buy
    // (basis 280, gain 20), NOT the old $100 pool lot.
    const { disposals } = run([
      row({ signature: 'old', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '300' }),
      row({ signature: 'rebuy', blockTime: new Date('2025-06-11T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '280' }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ proceedsUsd: 300, basisUsd: 280, gainUsd: 20, matchRule: '30-day' });
  });

  it('does NOT match a buy more than 30 days later (falls to the pool)', () => {
    const { disposals } = run([
      row({ signature: 'old', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '300' }),
      row({ signature: 'rebuy', blockTime: new Date('2025-07-15T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '280' }),
    ]);
    // Sell draws from the old $100 pool lot; the far rebuy stays pooled.
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ basisUsd: 100, matchRule: 'section-104' });
  });

  it('30-day matches oldest-first within the window', () => {
    // Sell 2 SOL @ $300/unit. Two rebuys in-window: day+5 @ $200, day+10 @ $400.
    // Oldest-first → first unit basis 200, second unit basis 400.
    const { disposals } = run([
      row({ signature: 'sell', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '2', amountRaw: sol('2'), priceUsd: '300' }),
      row({ signature: 'r1', blockTime: new Date('2025-06-06T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '200' }),
      row({ signature: 'r2', blockTime: new Date('2025-06-11T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '400' }),
    ]);
    expect(disposals).toHaveLength(2);
    expect(disposals.map((d) => d.basisUsd).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(disposals.every((d) => d.matchRule === '30-day')).toBe(true);
  });
});

describe('Section 104 — edge cases', () => {
  it('triple-split: one disposal crosses same-day + 30-day + pool', () => {
    // Pool seeded with 5 SOL @ $100 (old). Then on day D:
    //   same-day buy 3 SOL @ $500
    //   sell 10 SOL @ $300/unit  (proceeds 3000)
    //   30-day rebuy 2 SOL @ $400 (day D+5)
    // Match order: 3 same-day ($500 ea) + 2 thirty-day ($400 ea) + 5 pool ($100 ea).
    const { disposals } = run([
      row({ signature: 'old', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '5', amountRaw: sol('5'), priceUsd: '100' }),
      row({ signature: 'sd', blockTime: new Date('2025-06-01T06:00:00Z'), direction: 'in', amount: '3', amountRaw: sol('3'), priceUsd: '500' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T12:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '10', amountRaw: sol('10'), priceUsd: '300' }),
      row({ signature: 'bb', blockTime: new Date('2025-06-06T00:00:00Z'), direction: 'in', amount: '2', amountRaw: sol('2'), priceUsd: '400' }),
    ]);
    const byRule = (r: string) => disposals.filter((d) => d.matchRule === r);
    expect(byRule('same-day')).toHaveLength(1);
    expect(byRule('30-day')).toHaveLength(1);
    expect(byRule('section-104')).toHaveLength(1);
    // Basis: same-day 3*500=1500, 30-day 2*400=800, pool 5*100=500. Total 2800.
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    expect(totalBasis).toBeCloseTo(2800, 2);
    // Proceeds sum to the disposal total ($3000), split pro-rata by units.
    const totalProceeds = disposals.reduce((s, d) => s + d.proceedsUsd, 0);
    expect(totalProceeds).toBeCloseTo(3000, 2);
  });

  it('pool underflow: selling more than ever acquired → $0 basis remainder + caveat', () => {
    const { disposals, caveats } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '3', amountRaw: sol('3'), priceUsd: '300' }),
    ]);
    // 1 unit from pool (basis 100) + 2 units underflow (basis 0).
    expect(caveats.some((c) => c.kind === 'lot_underflow')).toBe(true);
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    expect(totalBasis).toBeCloseTo(100, 2);
  });

  it('missing proceeds: disposal without a price is omitted with a caveat', () => {
    const { disposals, caveats } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: null }),
    ]);
    expect(disposals).toHaveLength(0);
    expect(caveats.some((c) => c.kind === 'missing_proceeds')).toBe(true);
  });

  it('zero-basis acquisition: buy without a price pools at $0 and emits a caveat', () => {
    const { caveats } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: null }),
    ]);
    expect(caveats.some((c) => c.kind === 'zero_basis')).toBe(true);
  });

  it('self-transfer between two internal addresses is not a disposal', () => {
    // out of wA to INTERNAL, in to wB from INTERNAL, same signature & amount →
    // per-person netting collapses it; nothing realized.
    const { disposals } = run([
      row({ signature: 'buy', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'mv', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'out', walletId: 'wA', toAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'mv', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'in', walletId: 'wB', fromAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
    ], { internalAddresses: new Set(['INTERNAL']) });
    // The move nets to zero per-person (same mint, same amount, same signature).
    // The original buy is still in the pool; no realized disposal occurred.
    expect(disposals).toHaveLength(0);
  });

  it('untrackedIn fmv vs zero changes pooled basis', () => {
    const base = [
      row({ signature: 'in', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', fromAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ];
    const fmv = run(base, { internalAddresses: new Set(['INTERNAL']), untrackedIn: 'fmv' });
    const zero = run(base, { internalAddresses: new Set(['INTERNAL']), untrackedIn: 'zero' });
    expect(fmv.disposals[0]!.basisUsd).toBe(100);
    expect(zero.disposals[0]!.basisUsd).toBe(0);
  });
});

describe('Section 104 — unwind basis integrity', () => {
  it('internal-zero acquisition consumed same-day never yields negative basis', () => {
    // Acq received from INTERNAL under untrackedIn:'zero' → pooled at $0.
    // Same day, sell it. Same-day match must not remove FMV cost from a $0 pool.
    const { disposals } = run([
      row({ signature: 'in', blockTime: new Date('2025-06-01T06:00:00Z'), direction: 'in', fromAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T20:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ], { internalAddresses: new Set(['INTERNAL']), untrackedIn: 'zero' });
    // The acq was pooled at $0; whatever rule matches the sell, basis must be >= 0.
    for (const d of disposals) expect(d.basisUsd).toBeGreaterThanOrEqual(0);
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    // It was acquired at $0 cost basis (zero policy) → realized basis is $0, gain 150.
    expect(totalBasis).toBeCloseTo(0, 2);
  });

  it('pool never goes negative after unwinding a zero-cost same-day acquisition (other lots intact)', () => {
    // Old pool lot 1 SOL @ $100. Then internal-zero buy 1 SOL same day as a sell of 2 SOL.
    // Sell 2: 1 same-day (the zero-cost one, basis 0) + 1 pool (the old $100). Total basis 100, never negative.
    const { disposals } = run([
      row({ signature: 'old', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'zin', blockTime: new Date('2025-06-01T06:00:00Z'), direction: 'in', fromAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '500' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-01T20:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '2', amountRaw: sol('2'), priceUsd: '300' }),
    ], { internalAddresses: new Set(['INTERNAL']), untrackedIn: 'zero' });
    for (const d of disposals) expect(d.basisUsd).toBeGreaterThanOrEqual(0);
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    expect(totalBasis).toBeCloseTo(100, 2); // zero-cost same-day lot (0) + old pool lot (100)
  });

  it('migrate-out then 30-day rematch of the same lot never goes negative (defensive clamp)', () => {
    // Buy 1 SOL @ $100 (pooled). Two days later migrate that SOL to INTERNAL
    // (untrackedOut:'migrate') → pool drains to 0, but the acq is still in the
    // 30-day index. A sell 1 day after the buy (within 30d of the migrated acq)
    // could try to unwind a lot that already left via migrate-out. The pool must
    // never go negative and no disposal line may report a negative basis.
    const { disposals } = run([
      row({ signature: 'buy', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'sell', blockTime: new Date('2025-06-02T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      row({ signature: 'mig', blockTime: new Date('2025-06-05T00:00:00Z'), direction: 'out', toAddress: 'INTERNAL', amount: '1', amountRaw: sol('1'), priceUsd: '120' }),
    ], { internalAddresses: new Set(['INTERNAL']), untrackedOut: 'migrate' });
    for (const d of disposals) expect(d.basisUsd).toBeGreaterThanOrEqual(0);
  });
});

// Pins a KNOWN deviation from strict HMRC precedence (see the design doc's
// "cross-disposal same-day vs 30-day precedence" limitation). The single
// chronological pass lets an EARLIER disposal's 30-day rule consume an
// acquisition that is also the SAME-DAY match of a LATER disposal. HMRC ranks
// same-day above 30-day, so strictly the later disposal should win the acq.
// The AGGREGATE basis is identical either way (the acq's cost is consumed once);
// only per-disposal attribution differs, and it only moves a filed number if the
// two disposals straddle a tax-year boundary. This test locks in current
// behaviour so the deviation stays intentional, not silent.
describe('Section 104 — known precedence deviation (pinned)', () => {
  it('earlier disposal 30-day-consumes an acq that is the later disposal’s same-day match', () => {
    // D1 sells 1 SOL on 06-01; A (rebuy 1 SOL @ $500) lands 06-06 — inside D1's
    // 30-day window AND same calendar day as D2 (sell 1 SOL on 06-06).
    const { disposals } = run([
      row({ signature: 'd1', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '700' }),
      row({ signature: 'a', blockTime: new Date('2025-06-06T06:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '500' }),
      row({ signature: 'd2', blockTime: new Date('2025-06-06T20:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '900' }),
    ]);
    const d1 = disposals.find((d) => d.txHash === 'd1');
    const d2 = disposals.find((d) => d.txHash === 'd2');
    // CURRENT behaviour: D1 wins A via the 30-day rule; D2 falls through to a $0
    // underflow. (Strict HMRC: D2 same-day $500, D1 underflow.) Aggregate basis
    // is $500 either way.
    expect(d1?.matchRule).toBe('30-day');
    expect(d1?.basisUsd).toBeCloseTo(500, 2);
    expect(d2?.matchRule).toBe('section-104');
    expect(d2?.basisUsd).toBeCloseTo(0, 2);
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    expect(totalBasis).toBeCloseTo(500, 2);
  });
});
