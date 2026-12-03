import { describe, it, expect } from 'vitest';
import { buildTaxEvents, type LedgerRow } from '../src/services/tax-export/extract.js';

const SOL = 'So11111111111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

function row(over: Partial<LedgerRow>): LedgerRow {
  return {
    signature: 'sig1', blockTime: new Date('2026-03-01T10:00:00Z'),
    direction: 'in', fromAddress: 'FROM', toAddress: 'TO',
    mint: USDC, symbol: 'USDC', amount: '100', amountRaw: '100000000', priceUsd: '1',
    decimals: 6, walletId: 'w1',
    type: 'TRANSFER', isSpam: false, isBlocked: false, visible: true,
    isRentOverhead: false, ...over,
  };
}

// Derive a base-unit amountRaw from a decimal amount + decimals so per-test
// overrides that change `amount` keep a consistent (non-zero) residual.
function raw(amount: string, decimals: number): string {
  const [whole, frac = ''] = amount.split('.');
  const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return (BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt(padded || '0')).toString();
}

describe('buildTaxEvents', () => {
  it('maps a simple incoming transfer to a deposit', () => {
    const { events } = buildTaxEvents([row({ direction: 'in' })]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('deposit');
    expect(events[0]!.received).toMatchObject({ currency: 'USDC', amount: '100' });
    expect(events[0]!.sent).toBeUndefined();
  });

  it('a validator VOTE_FEES row is a withdrawal tagged fee (SOL spent = disposal at FMV), not a fee-only event', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'epoch:900:VOTE_FEES:IDENT', type: 'VOTE_FEES', direction: 'out', fromAddress: 'IDENT', toAddress: '', mint: SOL, symbol: 'SOL', amount: '2.1', amountRaw: raw('2.1', 9), decimals: 9, priceUsd: '150' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'withdrawal', tag: 'fee', netWorthUsd: '315' });
    expect(events[0]!.sent).toMatchObject({ currency: 'SOL', amount: '2.1' });
    expect(events[0]!.fee).toBeUndefined();
  });

  it('maps a simple outgoing transfer to a withdrawal', () => {
    const { events } = buildTaxEvents([row({ direction: 'out', toAddress: 'EXCH' })]);
    expect(events[0]!.kind).toBe('withdrawal');
    expect(events[0]!.sent).toMatchObject({ currency: 'USDC' });
  });

  it('collapses a swap (1 out + 1 in) into a single trade', () => {
    const { events } = buildTaxEvents([
      row({ signature: 's', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1.5', amountRaw: raw('1.5', 9), decimals: 9, priceUsd: '150' }),
      row({ signature: 's', type: 'SWAP', direction: 'in', mint: USDC, amount: '225', amountRaw: raw('225', 6), priceUsd: '1' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('trade');
    expect(events[0]!.sent).toMatchObject({ currency: 'SOL', amount: '1.5' });
    expect(events[0]!.received).toMatchObject({ currency: 'USDC', amount: '225' });
    expect(events[0]!.netWorthUsd).toBe('225');
  });

  it('collapses SOL + wSOL legs into one SOL leg', () => {
    const { events } = buildTaxEvents([
      row({ signature: 's', direction: 'in', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: raw('1', 9), decimals: 9, priceUsd: '150' }),
      row({ signature: 's', direction: 'in', mint: WSOL, symbol: 'wSOL', amount: '2', amountRaw: raw('2', 9), decimals: 9, priceUsd: '150' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.received).toMatchObject({ currency: 'SOL', amount: '3' });
  });

  it('splits a multi-mint tx: largest pair trades, leftover is a separate row', () => {
    const { events, caveats } = buildTaxEvents([
      row({ signature: 'm', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1.5', amountRaw: raw('1.5', 9), decimals: 9, priceUsd: '150' }),
      row({ signature: 'm', type: 'SWAP', direction: 'in', mint: USDC, amount: '225', amountRaw: raw('225', 6), priceUsd: '1' }),
      row({ signature: 'm', type: 'SWAP', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', amountRaw: raw('500', 6), priceUsd: null }),
    ]);
    expect(events).toHaveLength(2);
    const trade = events.find((e) => e.kind === 'trade')!;
    const extra = events.find((e) => e.kind === 'deposit')!;
    expect(trade.received!.currency).toBe('USDC');
    expect(extra.received!.currency).toBe('WIF');
    expect(trade.txHash).toBe(extra.txHash);
    expect(caveats.some((c) => c.kind === 'multi_asset_split')).toBe(true);
    expect(caveats.some((c) => c.kind === 'no_price')).toBe(true);
  });

  it('maps staking rewards to income', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'r', type: 'STAKE_REWARD', direction: 'in', mint: SOL, symbol: 'SOL', amount: '0.01', amountRaw: raw('0.01', 9), decimals: 9, priceUsd: '150' }),
    ]);
    expect(events[0]!.kind).toBe('income');
    expect(events[0]!.tag).toBe('staking_reward');
  });

  it('excludes an unreconciled validator row from events and records a caveat', () => {
    const sig = 'epoch:900:VALIDATOR_UNRECONCILED:ADDR';
    const { events, caveats } = buildTaxEvents([
      row({ signature: sig, type: 'VALIDATOR_UNRECONCILED', direction: 'in', mint: SOL, symbol: 'SOL', amount: '0.01', amountRaw: raw('0.01', 9), decimals: 9, priceUsd: '150' }),
    ]);
    expect(events).toHaveLength(0);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toMatchObject({ kind: 'validator_unreconciled', txHash: sig });
  });

  it('routes rent-overhead legs into the fee column, not into sent/received', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'f', type: 'SWAP', direction: 'out', mint: SOL, symbol: 'SOL', amount: '1', amountRaw: raw('1', 9), decimals: 9, priceUsd: '150' }),
      row({ signature: 'f', type: 'SWAP', direction: 'in', mint: USDC, amount: '150', amountRaw: raw('150', 6), priceUsd: '1' }),
      row({ signature: 'f', direction: 'out', mint: SOL, symbol: 'SOL', amount: '0.00204', amountRaw: raw('0.00204', 9), decimals: 9, priceUsd: '150', isRentOverhead: true }),
    ]);
    const trade = events.find((e) => e.kind === 'trade')!;
    expect(trade.sent!.amount).toBe('1');
    expect(trade.fee).toMatchObject({ currency: 'SOL', amount: '0.00204' });
  });

  it('excludes spam / blocked / invisible rows and records a caveat', () => {
    const { events, caveats } = buildTaxEvents([
      row({ signature: 'a', isSpam: true }),
      row({ signature: 'b', isBlocked: true }),
      row({ signature: 'c', visible: false }),
      row({ signature: 'd' }),
    ]);
    expect(events).toHaveLength(1);
    expect(caveats.find((c) => c.kind === 'skipped_hidden')?.message).toContain('3');
  });

  it('pins stablecoins to $1 and leaves Net Worth blank for unpriced mints', () => {
    const stable = buildTaxEvents([row({ signature: 's1', mint: USDC, amount: '50', amountRaw: raw('50', 6), priceUsd: null })]);
    expect(stable.events[0]!.netWorthUsd).toBe('50');

    const unpriced = buildTaxEvents([row({ signature: 's2', mint: WIF, symbol: 'WIF', amount: '500', amountRaw: raw('500', 6), priceUsd: null })]);
    expect(unpriced.events[0]!.netWorthUsd).toBeUndefined();
    expect(unpriced.caveats.some((c) => c.kind === 'no_price')).toBe(true);
  });

  it('treats an inbound rent-overhead leg as a deposit, not a paid fee', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'close', direction: 'in', mint: SOL, symbol: 'SOL', amount: '0.00204', amountRaw: raw('0.00204', 9), decimals: 9, priceUsd: '150', isRentOverhead: true }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('deposit');
    expect(events[0]!.received).toMatchObject({ currency: 'SOL', amount: '0.00204' });
    expect(events[0]!.fee).toBeUndefined();
  });

  it('emits a fee_only event when a signature has only outbound fee legs', () => {
    const { events } = buildTaxEvents([
      row({ signature: 'lut', direction: 'out', mint: SOL, symbol: 'SOL', amount: '0.0008', amountRaw: raw('0.0008', 9), decimals: 9, type: 'CREATE_LOOKUP_TABLE', isRentOverhead: true }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('fee_only');
    expect(events[0]!.tag).toBe('fee');
    expect(events[0]!.fee).toMatchObject({ currency: 'SOL', amount: '0.0008' });
  });

  it('flags an ambiguous symbol shared by two mints', () => {
    const { caveats } = buildTaxEvents([
      row({ signature: 'x1', mint: 'Mint1111111111111111111111111111111111111111', symbol: 'DUP', priceUsd: null }),
      row({ signature: 'x2', mint: 'Mint2222222222222222222222222222222222222222', symbol: 'DUP', priceUsd: null }),
    ]);
    expect(caveats.some((c) => c.kind === 'ambiguous_symbol')).toBe(true);
  });

  it('emits a resolvable no_price caveat (asset + date) for an unpriced token with a symbol', () => {
    const { caveats } = buildTaxEvents([
      row({ signature: 'np1', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', amountRaw: raw('500', 6), priceUsd: null }),
    ]);
    const np = caveats.find((c) => c.kind === 'no_price')!;
    expect(np.resolvable).toBe(true);
    expect(np.mint).toBe(WIF);
    expect(np.symbol).toBe('WIF');
    expect(np.txHash).toBe('np1');
    expect(typeof np.date).toBe('string');
  });

  it('marks an unpriced token without a symbol as not resolvable', () => {
    const { caveats } = buildTaxEvents([
      row({ signature: 'np2', direction: 'in', mint: WIF, symbol: null, amount: '500', amountRaw: raw('500', 6), priceUsd: null }),
    ]);
    const np = caveats.find((c) => c.kind === 'no_price')!;
    expect(np.resolvable).toBe(false);
  });

  it('emits one no_price caveat per unpriced asset in a multi-asset transaction', () => {
    const M2 = 'Mint2222222222222222222222222222222222222222';
    const { caveats } = buildTaxEvents([
      row({ signature: 'np3', direction: 'in', mint: WIF, symbol: 'WIF', amount: '500', amountRaw: raw('500', 6), priceUsd: null }),
      row({ signature: 'np3', direction: 'out', mint: M2, symbol: 'FOO', amount: '10', amountRaw: raw('10', 6), priceUsd: null }),
    ]);
    expect(caveats.filter((c) => c.kind === 'no_price')).toHaveLength(2);
  });
});
