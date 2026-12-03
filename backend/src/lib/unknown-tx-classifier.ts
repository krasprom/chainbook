/**
 * Reclassify Helius's `tx.type === 'UNKNOWN'` transactions into something
 * actionable.
 *
 * UNKNOWN is what Helius returns when its parser can't pattern-match the
 * instructions to a known protocol. The most common producers we see in
 * practice:
 *   • Cross-chain bridges (Wormhole/Allbridge wrappers, Mayan, deBridge,
 *     and the various "MetaMask Snap" tx that route through them).
 *   • Brand-new programs that Helius hasn't shipped a parser for yet.
 *   • Multi-program meta-instructions wrapping several flows.
 *
 * Heuristics here are deliberately conservative: when in doubt, leave the
 * type as UNKNOWN. We only relabel when we have strong evidence.
 */
import type { EnhancedTransaction } from '../adapters/helius-types.js';

/** Known program IDs that strongly imply a bridge-type transaction. */
const BRIDGE_PROGRAM_IDS = new Set<string>([
  'worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth', // Wormhole Token Bridge (mainnet)
  '3u8hJUVTA4jH1wYAyUur7FFZVQ8H635K3tSHHF4ssjQ5', // Wormhole Core
  'BridgeKL5XV1bLjAcS9YuhP9w8YZf6sTPAswmXfSv1jvV',// Allbridge core (placeholder)
  'BridgePVPbQzPL2gJYhSyymvqQpgFVrJtRxc26vV9Y2', // Generic bridge program (placeholder)
  'F9Mz1Bc1AZAPfgGsHeQbnVz3oUM7KuFK3kpxWpchz1XL', // Wormhole NFT bridge
  'mayanFinhEgkW9zT4UpHE2ddDQAA1JQ8s3hBbqxF2Y4',  // Mayan Finance (approx)
  'DEbrdGj3HsRsAzx6uH4MKyREKxVAfBydijLUF3ygsFfh',// deBridge gate
]);

/** Sources where UNKNOWN should be relabeled to BRIDGE. */
const BRIDGE_SOURCES = new Set<string>([
  'WORMHOLE',
  'ALLBRIDGE',
  'PORTAL',
  'MAYAN',
  'MAYAN_FINANCE',
  'DEBRIDGE',
  'PORTAL_BRIDGE',
]);

/** Sources whose UNKNOWN tx is almost always a regular SOL/SPL transfer. */
const VANILLA_TRANSFER_SOURCES = new Set<string>([
  'SYSTEM_PROGRAM',
  'SOLANA_PROGRAM_LIBRARY',
  'ASSOCIATED_TOKEN_PROGRAM',
]);

export interface ReclassifyHints {
  /** Did this tx have any token transfers in nativeTransfers + tokenTransfers? */
  hasMovement: boolean;
}

/**
 * Decide a friendlier type for a Helius tx whose `type === 'UNKNOWN'`.
 * Returns null when no confident reclassification is possible — caller
 * should keep `'UNKNOWN'`.
 */
export function reclassifyUnknown(
  tx: EnhancedTransaction,
  hints: ReclassifyHints,
): string | null {
  if (tx.type !== 'UNKNOWN') return null;

  // 1. Direct source match
  if (tx.source && BRIDGE_SOURCES.has(tx.source)) return 'BRIDGE';

  // 2. Instruction program match
  const programs = collectProgramIds(tx);
  if (programs.some((p) => BRIDGE_PROGRAM_IDS.has(p))) return 'BRIDGE';

  // 3. Vanilla transfer fallback — Helius sometimes can't classify simple
  //    SOL/SPL transfers when they're paired with a memo or compute-budget
  //    instruction. If movement exists and only system / SPL programs are
  //    involved, treat as TRANSFER.
  if (
    hints.hasMovement &&
    tx.source &&
    VANILLA_TRANSFER_SOURCES.has(tx.source) &&
    programs.every(isSystemishProgram)
  ) {
    return 'TRANSFER';
  }

  return null;
}

function collectProgramIds(tx: EnhancedTransaction): string[] {
  const out: string[] = [];
  for (const ix of tx.instructions ?? []) {
    if (ix.programId) out.push(ix.programId);
    for (const inner of ix.innerInstructions ?? []) {
      if (inner.programId) out.push(inner.programId);
    }
  }
  return out;
}

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const COMPUTE_BUDGET_ID = 'ComputeBudget111111111111111111111111111111';

function isSystemishProgram(pid: string): boolean {
  return (
    pid === SYSTEM_PROGRAM_ID ||
    pid === TOKEN_PROGRAM_ID ||
    pid === TOKEN_2022_PROGRAM_ID ||
    pid === ATA_PROGRAM_ID ||
    pid === MEMO_PROGRAM_ID ||
    pid === COMPUTE_BUDGET_ID
  );
}
