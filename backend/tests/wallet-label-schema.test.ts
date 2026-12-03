import { describe, it, expect } from 'vitest';
import { walletLabelSchema } from '../src/routes/wallets.js';

// A client-side label-encryption envelope is `enc:v1:<b64url>` — ~60+ chars even
// for a short label. The wallet label validator must accept it, otherwise
// creating/renaming a wallet fails with a 400 the moment encryption is on
// (contacts already have no cap; this closed the asymmetry). (CRYPTO-001)
const envelope = (n: number) => 'enc:v1:' + 'A'.repeat(n);

describe('walletLabelSchema', () => {
  it('accepts a normal plaintext label', () => {
    expect(walletLabelSchema.safeParse('Main wallet').success).toBe(true);
  });

  it('rejects an over-long plaintext label', () => {
    expect(walletLabelSchema.safeParse('x'.repeat(41)).success).toBe(false);
  });

  it('accepts an encryption envelope longer than the plaintext cap', () => {
    // ~200-char envelope (well over 40) — a real encrypted short label.
    expect(walletLabelSchema.safeParse(envelope(200)).success).toBe(true);
  });

  it('still bounds an absurdly large envelope', () => {
    expect(walletLabelSchema.safeParse(envelope(20_000)).success).toBe(false);
  });
});
