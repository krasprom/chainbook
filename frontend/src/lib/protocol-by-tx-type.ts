/**
 * Maps a Helius `transaction.type` to a human-readable protocol label.
 *
 * Used by `TransferTable` to override the per-leg counterparty (often a
 * random Kamino/Marginfi reserve PDA) with the canonical protocol name
 * when rendering the *collapsed* row for multi-leg flash-loan groups.
 * Helps the user understand "where the money went" without needing to
 * recognise raw PDAs.
 *
 * Returns null for types that don't have a single canonical protocol —
 * caller keeps the leg's own counterparty in that case.
 */
export function protocolLabelForType(type: string): string | null {
  if (type === 'FLASH_REPAY_RESERVE_LIQUIDITY') return 'Kamino Lend';
  if (type === 'FLASH_BORROW_RESERVE_LIQUIDITY') return 'Kamino Lend';
  if (type === 'FLASH_LOAN_END') return 'Marginfi';
  return null;
}
