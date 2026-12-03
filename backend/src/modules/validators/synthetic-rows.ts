import { SOL_MINT_NORMALIZED } from '../../adapters/helius-types.js';
import type { transfers } from '../../db/schema.js';
import { absBig, lamportsToSolString } from './epoch-math.js';

export type ValidatorRowType = 'VALIDATOR_INFLATION' | 'BLOCK_REWARD' | 'VOTE_FEES' | 'VALIDATOR_ADMISSION_TICKET' | 'VALIDATOR_UNRECONCILED';
export const SYNTHETIC_SOURCE = 'validator_epoch';

// Address suffix: the tax export nets rows by signature across wallets, so epoch rows must never collide.
export function syntheticSignature(epoch: number, type: ValidatorRowType, walletAddress: string): string {
  return `epoch:${epoch}:${type}:${walletAddress}`;
}

export function isSyntheticSignature(sig: string): boolean {
  return sig.startsWith('epoch:');
}

export interface SyntheticInput {
  userId: string;
  walletId: string;
  walletAddress: string;
  blockchain: string;
  epoch: number;
  type: ValidatorRowType;
  /** Signed: positive = into the wallet, negative = out of it. */
  lamports: bigint;
  slot: number;
  blockTime: Date;
  priceUsd: number | null;
}

export function buildSyntheticRow(i: SyntheticInput): typeof transfers.$inferInsert | null {
  if (i.lamports === 0n) return null;
  const direction = i.lamports > 0n ? 'in' : 'out';
  const abs = absBig(i.lamports);
  return {
    userId: i.userId,
    walletId: i.walletId,
    signature: syntheticSignature(i.epoch, i.type, i.walletAddress),
    blockTime: i.blockTime,
    direction,
    fromAddress: direction === 'in' ? '' : i.walletAddress,
    toAddress: direction === 'in' ? i.walletAddress : '',
    mint: SOL_MINT_NORMALIZED,
    symbol: 'SOL',
    amount: lamportsToSolString(abs),
    amountRaw: abs.toString(),
    decimals: 9,
    type: i.type,
    priceUsd: i.priceUsd != null ? String(i.priceUsd) : null,
    blockchain: i.blockchain,
    source: SYNTHETIC_SOURCE,
    txSource: null,
    slot: String(i.slot),
    txType: i.type,
    epoch: i.epoch,
    rawData: null,
    syncedAt: new Date(),
    isSpam: false,
    spamReason: null,
    isRentOverhead: false,
  };
}
