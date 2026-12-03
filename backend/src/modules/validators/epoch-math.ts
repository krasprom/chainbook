import { SLOTS_PER_EPOCH } from './constants.js';

export function epochStartSlot(epoch: number): number {
  return epoch * SLOTS_PER_EPOCH;
}

export function epochEndSlot(epoch: number): number {
  return (epoch + 1) * SLOTS_PER_EPOCH - 1;
}

export function solToLamports(sol: number | null | undefined): bigint {
  if (sol == null || !Number.isFinite(sol)) return 0n;
  return BigInt(Math.round(sol * 1e9));
}

export function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

export function lamportsToSolString(l: bigint): string {
  const a = absBig(l);
  const whole = a / 1_000_000_000n;
  const frac = (a % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${l < 0n ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
