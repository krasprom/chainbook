import type { EnhancedTransaction } from '../../adapters/helius-types.js';
import { ingestEnhancedTransactions } from '../../services/sync.js';
import { reopenSettledEpochs, type ValidatorBundle } from './repo.js';

/**
 * Ingest txs found by a scan or cross-reference into the bundle's wallets — both by default, so a
 * vote↔identity transfer lands on each side (the normalizer emits nothing for an uninvolved wallet) —
 * and reopen settled epochs the new rows fall into.
 */
export async function ingestForBundle(
  userId: string,
  b: ValidatorBundle,
  txs: EnhancedTransaction[],
  opts: { voteOnly?: boolean; forceType?: string } = {},
): Promise<number> {
  if (txs.length === 0) return 0;
  const slots = { vote: [] as number[], identity: [] as number[] };
  let inserted = 0;
  for (const w of opts.voteOnly ? [b.vote] : [b.vote, b.identity]) {
    const r = await ingestEnhancedTransactions(userId, w, txs, opts.forceType ? { forceType: opts.forceType } : {});
    inserted += r.inserted;
    (w.id === b.vote.id ? slots.vote : slots.identity).push(...r.insertedSlots);
  }
  await reopenSettledEpochs(b.validator.id, slots);
  return inserted;
}
