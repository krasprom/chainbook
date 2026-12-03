import type { Transfer } from '@/types/api';

// Vanilla single-leg `TRANSFER` is the boring everyday case (sending USDC
// to a friend, receiving SOL). AI explanation adds nothing there and each
// fresh click burns a paid Anthropic call. We only surface the Explain
// button when the transaction is non-trivial — multi-leg, a swap, a DeFi
// action, or any type Helius couldn't reduce to a plain TRANSFER. This
// keeps cost on the floor and prevents the button from feeling spammy on
// a page of routine transfers.
const TRIVIAL_TYPES: ReadonlySet<string> = new Set(['TRANSFER']);

export function isComplexTransfer(t: Transfer, legCount = 1): boolean {
  if (legCount > 1) return true;
  return !TRIVIAL_TYPES.has(t.type);
}
