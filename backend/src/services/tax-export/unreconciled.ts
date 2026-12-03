import type { Caveat } from './events.js';
import type { LedgerRow } from './extract.js';

export const VALIDATOR_UNRECONCILED = 'VALIDATOR_UNRECONCILED';

/**
 * An unexplained validator balance move is neither income nor a disposal — every tax path drops it and
 * surfaces a caveat dated at the row so period filters scope it.
 */
export function excludeUnreconciledValidatorRows<T extends Pick<LedgerRow, 'type' | 'signature' | 'blockTime'>>(
  rows: T[],
): { kept: T[]; caveats: Caveat[] } {
  const kept: T[] = [];
  const caveats: Caveat[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.type !== VALIDATOR_UNRECONCILED) { kept.push(r); continue; }
    if (seen.has(r.signature)) continue;
    seen.add(r.signature);
    caveats.push({
      kind: 'validator_unreconciled',
      message: 'Unreconciled validator balance change excluded from the export — locate it with “Find transactions” in the ledger.',
      txHash: r.signature,
      date: r.blockTime.toISOString(),
    });
  }
  return { kept, caveats };
}
