import type { Transfer } from '@/types/api';

// Jito's per-epoch housekeeping on a validator identity: the tip-payment program flushes leftover tips to the
// receiver several times per epoch (tiny `in` rows), the identity's own change_tip_receiver / change_block_builder
// txs are fee-only. ~20 rows per epoch since Alpenglow that only matter as one per-epoch net.
const JITO_HOUSEKEEPING_TYPES = new Set(['CHANGE_TIP_RECEIVER', 'CHANGE_BLOCK_BUILDER']);
const JITO_SOURCES = new Set(['JITO_TIP_PAYMENT', 'JITO_TIP_DISTRIBUTION']);

// One Jito MEV "event" per epoch: the identity pays the tip-distribution account's rent during the epoch, the
// vote account claims the commission one or more epochs later. `epoch` on both rows is the tip-distribution epoch
// (the claim row carries it from the backend; the init row's slot epoch is the same epoch).
const MEV_TYPES = new Set(['MEV_COMMISSION', 'INIT_TIP_DISTRIBUTION_ACCOUNT']);

export function isJitoHousekeeping(t: Pick<Transfer, 'type' | 'txSource' | 'epoch'>): boolean {
  if (t.epoch == null) return false;
  if (JITO_HOUSEKEEPING_TYPES.has(t.type)) return true;
  return t.type === 'FEE' && t.txSource != null && JITO_SOURCES.has(t.txSource);
}

/** Rows that fold into the same per-epoch housekeeping group; null when the row is not housekeeping. */
export function housekeepingGroupKey(t: Pick<Transfer, 'type' | 'txSource' | 'epoch' | 'walletId'>): string | null {
  return isJitoHousekeeping(t) ? `jito:${t.walletId}:${t.epoch}` : null;
}

/** Rows whose counterparty cell shows the epoch chip instead of an address. */
export function isEpochLabelled(t: Pick<Transfer, 'type' | 'epoch'>): boolean {
  return t.epoch != null && MEV_TYPES.has(t.type);
}

/** MEV claim + TDA rent of one validator and epoch; `validatorOf` maps a wallet to its validator id (null = plain wallet). */
export function mevGroupKey(t: Pick<Transfer, 'type' | 'epoch' | 'walletId'>, validatorOf: (walletId: string) => string | null | undefined): string | null {
  if (!isEpochLabelled(t)) return null;
  const v = validatorOf(t.walletId);
  return v ? `mev:${v}:${t.epoch}` : null;
}
