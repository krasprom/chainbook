import { describe, it, expect } from 'vitest';
import { computeDisposals, filterForInventory, type CostBasisOpts } from '../src/services/tax-export/cost-basis.js';
import { nettedGroups } from '../src/services/tax-export/netting.js';
import type { LedgerRow } from '../src/services/tax-export/extract.js';

const SOL = 'So11111111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const D = 9; // SOL decimals
function sol(n: string): string { return (BigInt(Math.round(Number(n) * 1e9))).toString(); }

function row(o: Partial<LedgerRow>): LedgerRow {
  return { signature: 's', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in',
    fromAddress: 'EXT', toAddress: 'EXT', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: sol('1'),
    priceUsd: '100', decimals: D, walletId: 'wA', type: 'TRANSFER', isSpam: false, isBlocked: false,
    visible: true, isRentOverhead: false, ...o };
}
const OPTS: CostBasisOpts = { scope: 'per-wallet', internalAddresses: new Set(), untrackedOut: 'migrate', untrackedIn: 'zero' };
function run(rows: LedgerRow[], opts: Partial<CostBasisOpts> = {}) {
  return computeDisposals(nettedGroups(filterForInventory(rows), { perWallet: true }), { ...OPTS, ...opts });
}

describe('computeDisposals FIFO', () => {
  it('buy then sell produces one realized line with proceeds/basis/gain', () => {
    const { disposals } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ]);
    expect(disposals).toHaveLength(1);
    // term/box are NOT on RealizedLine — they're derived by the US formatter (Phase C).
    expect(disposals[0]).toMatchObject({ proceedsUsd: 150, basisUsd: 100, gainUsd: 50 });
    expect(disposals[0]!.acquiredAt.getTime()).toBe(new Date('2025-01-01T00:00:00Z').getTime());
    expect(disposals[0]!.disposedAt.getTime()).toBe(new Date('2025-06-01T00:00:00Z').getTime());
  });

  it('validator VOTE_FEES dispose SOL lots at FMV: gain = FMV − basis, inventory shrinks by the burned SOL', () => {
    const { disposals } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '5', amountRaw: sol('5'), priceUsd: '100' }),
      row({ signature: 'epoch:900:VOTE_FEES:IDENT', type: 'VOTE_FEES', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', fromAddress: 'IDENT', toAddress: '', amount: '2', amountRaw: sol('2'), priceUsd: '150' }),
      row({ signature: 'd', blockTime: new Date('2025-07-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '4', amountRaw: sol('4'), priceUsd: '200' }),
    ]);
    expect(disposals.map((d) => [d.txHash, d.proceedsUsd, d.basisUsd, d.gainUsd, d.basisIsZero])).toEqual([
      ['epoch:900:VOTE_FEES:IDENT', 300, 200, 100, false],
      // Only 3 SOL of basis remain after the fees burned 2: the last SOL of the sale is an underflow.
      ['d', 600, 300, 300, false],
      ['d', 200, 0, 200, true],
    ]);
  });

  it('per-person scope pools across wallets (sell from wB consumes a wA buy)', () => {
    const { disposals } = computeDisposals(
      nettedGroups([
        row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
        row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', walletId: 'wB', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      ], { perWallet: false }),
      { ...OPTS, scope: 'per-person' },
    );
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ basisUsd: 100, gainUsd: 50 }); // not a $0 underflow
  });

  it('FIFO across two lots emits two rows with different acquired dates', () => {
    const { disposals } = run([
      row({ signature: 'b1', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'b2', blockTime: new Date('2025-02-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '200' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '2', amountRaw: sol('2'), priceUsd: '300' }),
    ]);
    expect(disposals).toHaveLength(2);
    // proceeds split pro-rata by units: 1 SOL each at $300/2 = $150 proceeds per row
    expect(disposals.map((d) => d.basisUsd).sort()).toEqual([100, 200]);
    expect(disposals[0]!.acquiredAt.getTime()).toBeLessThan(disposals[1]!.acquiredAt.getTime());
  });

  it('consumes many lots in strict FIFO order (cursor refactor guard)', () => {
    // 50 acquisitions at increasing basis, then one disposal of all 50 units.
    // FIFO must consume them oldest-first, so the emitted rows carry basis
    // 100, 101, 102, ... in acquired-date order. This exercises the lot-
    // consumption path heavily (the O(n^2) shift hot spot) and pins ordering.
    const rows: LedgerRow[] = [];
    for (let i = 0; i < 50; i += 1) {
      rows.push(row({
        signature: `b${i}`,
        blockTime: new Date(Date.UTC(2025, 0, i + 1)),
        direction: 'in',
        amount: '1',
        amountRaw: sol('1'),
        priceUsd: String(100 + i),
      }));
    }
    rows.push(row({
      signature: 'sell',
      blockTime: new Date('2025-12-01T00:00:00Z'),
      direction: 'out',
      toAddress: 'EXT',
      amount: '50',
      amountRaw: sol('50'),
      priceUsd: '10000', // $200/unit proceeds
    }));
    const { disposals } = run(rows);
    expect(disposals).toHaveLength(50);
    // Rows are emitted in FIFO order; basis follows the acquisition order.
    expect(disposals.map((d) => d.basisUsd)).toEqual(
      Array.from({ length: 50 }, (_, i) => 100 + i),
    );
    // Acquired dates strictly increasing (oldest-first consumption).
    for (let i = 1; i < disposals.length; i += 1) {
      expect(disposals[i]!.acquiredAt.getTime()).toBeGreaterThan(disposals[i - 1]!.acquiredAt.getTime());
    }
    // Total basis = sum(100..149); total proceeds = $10000.
    const totalBasis = disposals.reduce((s, d) => s + d.basisUsd, 0);
    expect(totalBasis).toBe((100 + 149) * 50 / 2);
  });
});

describe('gas/fee policy — charged once per tx', () => {
  it('swap: gas reduces disposal proceeds and is NOT also capitalized into the swapped-in lot', () => {
    const { disposals } = run([
      // acquire 1 SOL @ $100
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      // swap: sell 1 SOL ($150) -> 150 USDC, paying 0.01 SOL gas (= $1.50)
      row({ signature: 'swap', blockTime: new Date('2025-06-01T00:00:00Z'), type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      row({ signature: 'swap', blockTime: new Date('2025-06-01T00:00:00Z'), type: 'SWAP', direction: 'in', mint: USDC, symbol: 'USDC', amount: '150', amountRaw: '150000000', priceUsd: '1', decimals: 6 }),
      row({ signature: 'swap', blockTime: new Date('2025-06-01T00:00:00Z'), type: 'FEE', direction: 'out', mint: SOL, symbol: 'SOL', amount: '0.01', amountRaw: sol('0.01'), priceUsd: '150' }),
      // later: sell the 150 USDC for $150 to expose its stored basis
      row({ signature: 'sell2', blockTime: new Date('2025-07-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', mint: USDC, symbol: 'USDC', amount: '150', amountRaw: '150000000', priceUsd: '1', decimals: 6 }),
    ]);
    const solLine = disposals.find((d) => d.symbol === 'SOL')!;
    // proceeds 150 - 1.50 gas = 148.50; basis 100; gain 48.50
    expect(solLine.proceedsUsd).toBe(148.5);
    expect(solLine.gainUsd).toBe(48.5);
    // USDC lot basis stays $150 (FMV) — gas was already taken on the disposal side, not double-counted
    const usdcLine = disposals.find((d) => d.symbol === 'USDC')!;
    expect(usdcLine.basisUsd).toBe(150);
  });
});

describe('gas exceeding proceeds is surfaced, not silent (TAX-002)', () => {
  it('emits a fee_exceeds_proceeds caveat when gas USD >= the disposal proceeds', () => {
    const { disposals, caveats } = run([
      // acquire 1 SOL @ $100 (basis)
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      // dispose 0.01 SOL (= $1.50) paying 0.1 SOL gas (= $15) — gas swallows proceeds
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), type: 'TRANSFER', direction: 'out', toAddress: 'EXT', mint: SOL, symbol: 'SOL', amount: '0.01', amountRaw: sol('0.01'), priceUsd: '150' }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), type: 'FEE', direction: 'out', mint: SOL, symbol: 'SOL', amount: '0.1', amountRaw: sol('0.1'), priceUsd: '150' }),
    ]);
    const line = disposals.find((x) => x.symbol === 'SOL')!;
    expect(line.proceedsUsd).toBe(0); // clamped
    expect(caveats.some((c) => c.kind === 'fee_exceeds_proceeds')).toBe(true);
  });
});

describe('self-transfer + untracked toggles', () => {
  it('cross-wallet same-signature transfer migrates the lot (no disposal)', () => {
    const { disposals } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      // self-transfer wA -> wB in one signature
      row({ signature: 't', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'out', walletId: 'wA', toAddress: 'wB-ata', amount: '1', amountRaw: sol('1'), priceUsd: '120' }),
      row({ signature: 't', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'in', walletId: 'wB', fromAddress: 'wA-ata', amount: '1', amountRaw: sol('1'), priceUsd: '120' }),
      // later sell from wB — basis + acquired date must come from the original wA buy
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', walletId: 'wB', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ]);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ walletId: 'wB', basisUsd: 100, gainUsd: 50 });
    expect(disposals[0]!.acquiredAt.getTime()).toBe(new Date('2025-01-01T00:00:00Z').getTime());
  });

  it('untracked OUT=dispose realizes a gain; =migrate does not', () => {
    const rows = [
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'o', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', walletId: 'wA', toAddress: 'INTERNAL-ADDR', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ];
    const internal = { internalAddresses: new Set(['INTERNAL-ADDR']) };
    expect(run(rows, { ...internal, untrackedOut: 'migrate' }).disposals).toHaveLength(0);
    expect(run(rows, { ...internal, untrackedOut: 'dispose' }).disposals).toHaveLength(1);
  });

  it('untracked IN=fmv sets market basis; =zero sets $0', () => {
    const rows = (sig: string) => [
      row({ signature: 'i', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', fromAddress: 'INTERNAL-ADDR', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
      row({ signature: 'd'+sig, blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', walletId: 'wA', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ];
    const internal = { internalAddresses: new Set(['INTERNAL-ADDR']) };
    expect(run(rows('a'), { ...internal, untrackedIn: 'fmv' }).disposals[0]!.basisUsd).toBe(100);
    expect(run(rows('b'), { ...internal, untrackedIn: 'zero' }).disposals[0]!.basisUsd).toBe(0);
  });
});

describe('per-person self-transfer correctness', () => {
  it('a same-signature self-transfer nets out before the engine (no phantom disposal)', () => {
    const { disposals } = computeDisposals(
      nettedGroups([
        row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
        // self-transfer wA -> wB in one signature — nets to zero under perWallet=false
        row({ signature: 't', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'out', walletId: 'wA', toAddress: 'wB-ata', amount: '1', amountRaw: sol('1'), priceUsd: '120' }),
        row({ signature: 't', blockTime: new Date('2025-03-01T00:00:00Z'), direction: 'in', walletId: 'wB', fromAddress: 'wA-ata', amount: '1', amountRaw: sol('1'), priceUsd: '120' }),
        row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', walletId: 'wB', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
      ], { perWallet: false }),
      { ...OPTS, scope: 'per-person' },
    );
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toMatchObject({ walletId: null, basisUsd: 100, gainUsd: 50 });
  });

  it('guards against the invalid pairing: per-person scope + perWallet=true netting throws', () => {
    const groups = nettedGroups([
      row({ signature: 'b', direction: 'in', walletId: 'wA', amount: '1', amountRaw: sol('1'), priceUsd: '100' }),
    ], { perWallet: true });
    expect(() => computeDisposals(groups, { ...OPTS, scope: 'per-person' }))
      .toThrow(/per-person scope requires perWallet=false/);
  });
});

describe('row filtering + stablecoins', () => {
  it('user-hidden (visible=false) rows still count toward inventory', () => {
    const { disposals } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100', visible: false }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ]);
    expect(disposals[0]!.basisUsd).toBe(100); // not a $0-basis underflow
  });
  it('spam/blocked rows are excluded from inventory', () => {
    const { disposals } = run([
      row({ signature: 'b', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '1', amountRaw: sol('1'), priceUsd: '100', isSpam: true }),
      row({ signature: 'd', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: '150' }),
    ]);
    // buy was spam-dropped -> the sell is a lot underflow with $0 basis
    expect(disposals[0]!.basisUsd).toBe(0);
    expect(disposals[0]!.basisIsZero).toBe(true);
  });
});

describe('detail caveats carry txHash + amount (for the UI detail tables)', () => {
  it('zero_basis (no-price acquire) and missing_proceeds (no-price disposal) include txHash + amount', () => {
    const { caveats } = run([
      // acquire 2 SOL with NO price -> zero_basis lot
      row({ signature: 'buy', blockTime: new Date('2025-01-01T00:00:00Z'), direction: 'in', amount: '2', amountRaw: sol('2'), priceUsd: null }),
      // dispose 1 SOL with NO price -> missing_proceeds (lot exists from the buy)
      row({ signature: 'sell', blockTime: new Date('2025-06-01T00:00:00Z'), direction: 'out', toAddress: 'EXT', amount: '1', amountRaw: sol('1'), priceUsd: null }),
    ]);
    const zb = caveats.find((c) => c.kind === 'zero_basis')!;
    expect(zb.txHash).toBe('buy');
    expect(zb.amount).toBe('2');
    const mp = caveats.find((c) => c.kind === 'missing_proceeds')!;
    expect(mp.txHash).toBe('sell');
    expect(mp.amount).toBe('1');
  });
});
