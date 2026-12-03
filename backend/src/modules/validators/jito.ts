import bs58 from 'bs58';
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/addresses';
import type { EnhancedTransaction } from '../../adapters/helius-types.js';
import { JITO_TIP_DISTRIBUTION_PROGRAM } from './constants.js';

const enc = getAddressEncoder();

export async function tipDistributionAddress(vote: string, epoch: number): Promise<string> {
  const epochLe = new Uint8Array(8);
  new DataView(epochLe.buffer).setBigUint64(0, BigInt(epoch), true);
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(JITO_TIP_DISTRIBUTION_PROGRAM),
    seeds: ['TIP_DISTRIBUTION_ACCOUNT', enc.encode(address(vote)), epochLe],
  });
  return pda;
}

/** The validator's own claim marker: exactly one signature = its MEV claim (the TDA carries every delegator's claim). */
export async function claimStatusAddress(vote: string, tda: string): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(JITO_TIP_DISTRIBUTION_PROGRAM),
    seeds: ['CLAIM_STATUS', enc.encode(address(vote)), enc.encode(address(tda))],
  });
  return pda;
}

// sha256("global:claim")[0..8] — the Anchor discriminator of the tip-distribution `claim` instruction.
const CLAIM_DISCRIMINATOR = [62, 198, 214, 193, 213, 159, 108, 210];

function decodeIxData(data: string): Uint8Array | null {
  try {
    return bs58.decode(data);
  } catch {
    return null;
  }
}

/**
 * Lamports the tip-distribution program paid to `vote` in `tx`, or null when the tx is not that claim.
 * `getSignaturesForAddress(claimStatus)` lists every tx that merely mentions the PDA, and anyone can credit a vote
 * account in such a tx, so the proof is the instruction itself: program id, `claim` discriminator, the PDA followed
 * by the claimant (the account list is config, tda, [merkle_root_upload_config], claim_status, claimant, payer,
 * system — it grew once, so the PDA anchors the position), and the amount read from the instruction data
 * (discriminator, bump u8, amount u64 LE, proof). Inner instructions count: on mainnet the claim is a CPI from a crank.
 */
export function tipClaimAmount(tx: EnhancedTransaction, claimStatus: string, vote: string): bigint | null {
  if (tx.transactionError) return null;
  let total: bigint | null = null;
  for (const ix of (tx.instructions ?? []).flatMap((top) => [top, ...(top.innerInstructions ?? [])])) {
    if (ix.programId !== JITO_TIP_DISTRIBUTION_PROGRAM) continue;
    const at = ix.accounts.indexOf(claimStatus);
    if (at < 0 || ix.accounts[at + 1] !== vote) continue;
    const data = decodeIxData(ix.data);
    if (!data || data.length < 17 || CLAIM_DISCRIMINATOR.some((b, i) => data[i] !== b)) continue;
    total = (total ?? 0n) + new DataView(data.buffer, data.byteOffset + 9, 8).getBigUint64(0, true);
  }
  return total;
}
