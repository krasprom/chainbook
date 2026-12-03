import { describe, it, expect } from 'vitest';
import { labelForTxSource } from '../src/lib/tx-source-labels.js';

describe('labelForTxSource', () => {
  it('returns the curated label for known protocol sources', () => {
    expect(labelForTxSource('JUPITER')).toBe('Jupiter');
    expect(labelForTxSource('RAYDIUM')).toBe('Raydium');
    expect(labelForTxSource('KAMINO')).toBe('Kamino');
  });

  it('returns null for system-program-ish sources (counterparty is the real wallet)', () => {
    expect(labelForTxSource('SYSTEM_PROGRAM')).toBeNull();
    expect(labelForTxSource('SOLANA_PROGRAM_LIBRARY')).toBeNull();
    expect(labelForTxSource('ASSOCIATED_TOKEN_PROGRAM')).toBeNull();
    expect(labelForTxSource('COMPUTE_BUDGET')).toBeNull();
    expect(labelForTxSource('ADDRESS_LOOKUP_TABLE')).toBeNull();
  });

  // Reproducer for the "Phantom" report: an ordinary SPL TRANSFER where
  // Helius set tx.source = "PHANTOM" because the sender signed via the
  // Phantom wallet app. The receiver should NOT be labelled "Phantom" —
  // that name is about the sender's tooling, not about the counterparty.
  it('returns null for wallet-client sources (sender app, not counterparty)', () => {
    for (const src of [
      'PHANTOM',
      'SOLFLARE',
      'BACKPACK',
      'GLOW',
      'SLOPE',
      'TRUST_WALLET',
      'COINBASE_WALLET',
      'MATH_WALLET',
      'TIPLINK',
    ]) {
      expect(labelForTxSource(src), src).toBeNull();
    }
  });

  it('title-cases truly-unknown SCREAMING_SNAKE_CASE sources as a fallback', () => {
    expect(labelForTxSource('FUTURE_PROTOCOL_X')).toBe('Future Protocol X');
    expect(labelForTxSource('NEW_DEX')).toBe('New Dex');
  });

  it('treats null/undefined/empty input as no label', () => {
    expect(labelForTxSource(null)).toBeNull();
    expect(labelForTxSource(undefined)).toBeNull();
    expect(labelForTxSource('')).toBeNull();
  });
});
