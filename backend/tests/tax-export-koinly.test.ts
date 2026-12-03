import { describe, it, expect } from 'vitest';
import { koinly } from '../src/services/tax-export/formats/koinly.js';
import { getFormatter, FORMAT_IDS } from '../src/services/tax-export/formats/registry.js';
import type { TaxEvent } from '../src/services/tax-export/events.js';

const KOINLY_HEADER = [
  'Date', 'Sent Amount', 'Sent Currency', 'Received Amount', 'Received Currency',
  'Fee Amount', 'Fee Currency', 'Net Worth Amount', 'Net Worth Currency',
  'Label', 'Description', 'TxHash',
];

function ev(over: Partial<TaxEvent>): TaxEvent {
  return { ts: new Date('2026-05-14T17:42:55Z'), kind: 'deposit', sourceType: 'TRANSFER', tag: null, txHash: 'h', ...over };
}

describe('koinly formatter', () => {
  it('emits the fixed 12-column header in order', () => {
    const { columns } = koinly.build([]);
    expect(columns).toEqual(KOINLY_HEADER);
  });

  it('formats a trade row with the swap label and UTC date', () => {
    const { rows } = koinly.build([ev({
      kind: 'trade', sourceType: 'SWAP',
      sent: { amount: '1.5', currency: 'SOL', mint: 'm1' },
      received: { amount: '225', currency: 'USDC', mint: 'm2' },
      netWorthUsd: '225', counterparty: 'Jupiter v6', txHash: 'sig',
    })]);
    expect(rows[0]).toEqual([
      '2026-05-14 17:42:55 UTC', '1.5', 'SOL', '225', 'USDC',
      '', '', '225', 'USD', 'swap', 'SWAP · Jupiter v6', 'sig',
    ]);
  });

  it('labels staking-reward income as reward and airdrops as airdrop', () => {
    const reward = koinly.build([ev({ kind: 'income', tag: 'staking_reward' })]).rows[0]!;
    expect(reward[9]).toBe('reward');
    const airdrop = koinly.build([ev({ kind: 'deposit', tag: 'airdrop' })]).rows[0]!;
    expect(airdrop[9]).toBe('airdrop');
    // Validator vote fees: SOL spent as an expense.
    const cost = koinly.build([ev({ kind: 'withdrawal', tag: 'fee' })]).rows[0]!;
    expect(cost[9]).toBe('cost');
  });

  it('leaves both Net Worth columns blank when unpriced', () => {
    const row = koinly.build([ev({ received: { amount: '500', currency: 'WIF', mint: 'm' } })]).rows[0]!;
    expect(row[7]).toBe('');
    expect(row[8]).toBe('');
  });

  it('orders rows chronologically, trade before split siblings of one tx', () => {
    const { rows } = koinly.build([
      ev({ ts: new Date('2026-05-02T00:00:00Z'), kind: 'deposit', txHash: 'b' }),
      ev({ ts: new Date('2026-05-01T00:00:00Z'), kind: 'deposit', txHash: 'a' }),
      ev({ ts: new Date('2026-05-01T00:00:00Z'), kind: 'trade', txHash: 'a' }),
    ]);
    expect(rows.map((r) => [r[0], r[9] || r[10]])).toEqual([
      ['2026-05-01 00:00:00 UTC', 'swap'],
      ['2026-05-01 00:00:00 UTC', 'TRANSFER'],
      ['2026-05-02 00:00:00 UTC', 'TRANSFER'],
    ]);
  });
});

describe('formatter registry', () => {
  it('resolves koinly and lists ids', () => {
    expect(getFormatter('koinly')).toBe(koinly);
    expect(FORMAT_IDS).toContain('koinly');
  });
  it('returns undefined for unknown formats', () => {
    expect(getFormatter('nope')).toBeUndefined();
  });
});
