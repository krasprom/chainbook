import type { HeliusClient } from './helius.js';
import {
  SOL_MINT_NORMALIZED,
  WSOL_MINT,
  type EnhancedTransaction,
} from './helius-types.js';

export interface SymbolEntry {
  symbol: string | null;
  decimals: number | null;
}

/** Hardcoded entries for mints that DAS does not resolve well. */
const HARDCODED: Record<string, SymbolEntry> = {
  [SOL_MINT_NORMALIZED]: { symbol: 'SOL', decimals: 9 },
  [WSOL_MINT]: { symbol: 'wSOL', decimals: 9 },
};

/**
 * Collect every unique mint referenced by a batch of transactions
 * (top-level tokenTransfers + accountData token balance changes).
 */
export function collectMints(txs: EnhancedTransaction[]): string[] {
  const set = new Set<string>();
  for (const tx of txs) {
    for (const t of tx.tokenTransfers) set.add(t.mint);
    for (const ad of tx.accountData) {
      for (const tbc of ad.tokenBalanceChanges) set.add(tbc.mint);
    }
  }
  // SOL never appears in tokenTransfers but still needs a symbol.
  set.delete(SOL_MINT_NORMALIZED);
  return [...set];
}

/**
 * Resolve symbol+decimals for the given mints via Helius DAS.
 * Always populated for SOL/wSOL via hardcoded fallbacks.
 */
export async function prefetchSymbols(
  client: HeliusClient,
  mints: string[],
): Promise<Map<string, SymbolEntry>> {
  const out = new Map<string, SymbolEntry>(Object.entries(HARDCODED));
  const toFetch = mints.filter((m) => !out.has(m));
  if (toFetch.length === 0) return out;
  const fetched = await client.getAssetBatch(toFetch);
  for (const [mint, entry] of fetched) out.set(mint, entry);
  return out;
}

/** Build a synchronous resolver suitable for `NormalizeOptions.resolveSymbol`. */
export function makeSymbolResolver(
  table: Map<string, SymbolEntry>,
): (mint: string) => string | null {
  return (mint) => table.get(mint)?.symbol ?? null;
}
