/**
 * Solana mainnet-beta epoch math.
 *
 * IMPORTANT: mainnet-beta genesis has warmup DISABLED, so every epoch is a fixed
 * 432_000 slots counted from slot 0 — epoch = floor(slot / 432_000). Do NOT use
 * `EpochSchedule::default()` (which DOES warm up from a 32-slot epoch and shifts
 * everything by 13 epochs) — that was the old bug: it reported epoch 1012 for a
 * slot that getEpochInfo says is epoch 999.
 *
 * Verified against getEpochInfo: absoluteSlot 431_749_092 → epoch 999
 * (epoch 999 starts at slot 431_568_000 = 999 * 432_000).
 */

export const SOLANA_SLOTS_PER_EPOCH = 432_000;

/** Convert an absolute slot to its mainnet-beta epoch number. */
export function epochForSlot(slot: number): number {
  if (!Number.isFinite(slot) || slot < 0) return 0;
  return Math.floor(slot / SOLANA_SLOTS_PER_EPOCH);
}
