import { describe, it, expect } from 'vitest';
import { createSpamDetector } from '../src/services/spam-detector.js';
import type { WalletTransfer } from '../src/adapters/helius-types.js';

const SOL_MINT = 'So11111111111111111111111111111111111111111';
const MY_WALLET = 'BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT';
const RANDOM_SENDER = 'XyzAbcDeFgHiJkLmNoPqRsTuVwXyZ123456789aBcDe';

function leg(over: Partial<WalletTransfer> = {}): WalletTransfer {
  return {
    signature: 'sig-x',
    timestamp: 1_777_500_000,
    mint: SOL_MINT,
    direction: 'in',
    amount: 0.00001,
    amountRaw: '10000',
    decimals: 9,
    counterparty: RANDOM_SENDER,
    fromAddress: RANDOM_SENDER,
    toAddress: MY_WALLET,
    type: 'TRANSFER',
    source: null,
    blockchain: 'solana',
    ...over,
  } as WalletTransfer;
}

describe('spam detector — sub-0.0001 SOL poison rule', () => {
  it('flags exactly 0.00001 SOL incoming from any unknown sender', () => {
    const det = createSpamDetector([MY_WALLET], { priceFor: () => 100 });
    const out = det.evaluate(leg());
    expect(out.isSpam).toBe(true);
    expect(out.reason).toMatch(/poisoning dust/);
  });

  it('flags 0.00001 SOL even when priceFor returns null (recomputeSpamForUser case)', () => {
    // recomputeSpamForUser builds the price table only from the latest
    // sync's transactions. Old rows have block_times outside that table,
    // so priceFor returns null. The SOL-lamport check must run anyway —
    // it's price-independent.
    const det = createSpamDetector([MY_WALLET], { priceFor: () => null });
    const out = det.evaluate(leg());
    expect(out.isSpam).toBe(true);
    expect(out.reason).toMatch(/poisoning dust/);
  });

  it('flags any sub-0.0001 SOL value, not just the canonical 0.00001', () => {
    const det = createSpamDetector([MY_WALLET], { priceFor: () => 100 });
    for (const lamports of ['1', '50', '5000', '49999', '99999']) {
      const out = det.evaluate(leg({ amountRaw: lamports, amount: Number(lamports) / 1e9 }));
      expect(out.isSpam, `lamports=${lamports}`).toBe(true);
    }
  });

  it('does NOT flag exactly 100_000 lamports (boundary — strict <)', () => {
    const det = createSpamDetector([MY_WALLET], { priceFor: () => 100 });
    // 0.0001 SOL × $100 = $0.01 — still under the $0.10 dust threshold,
    // so the existing fuzzy/lookalike branch will run; with no address
    // collision against MY_WALLET, no flag.
    const out = det.evaluate(leg({ amountRaw: '100000', amount: 0.0001 }));
    expect(out.isSpam).toBe(false);
  });

  it('does NOT flag if sender is itself trusted (own wallet, contact, prior payee)', () => {
    const det = createSpamDetector([MY_WALLET, RANDOM_SENDER], { priceFor: () => 100 });
    const out = det.evaluate(leg());
    expect(out.isSpam).toBe(false);
  });

  it('does NOT flag outgoing tiny SOL', () => {
    const det = createSpamDetector([MY_WALLET], { priceFor: () => 100 });
    const out = det.evaluate(leg({ direction: 'out' }));
    expect(out.isSpam).toBe(false);
  });
});
