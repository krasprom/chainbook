/**
 * Predefined palette of 20 wallet colours. Names are kept stable across DB
 * + API + UI; the actual hex/css value lives in the frontend shared module.
 *
 * Picked to be visually distinct on a cream background and to span the full
 * hue circle without any near-duplicates.
 */
export const WALLET_COLOR_NAMES = [
  'slate',
  'gray',
  'zinc',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const;

export type WalletColor = (typeof WALLET_COLOR_NAMES)[number];

export const WALLET_COLOR_SET = new Set<string>(WALLET_COLOR_NAMES);

export function isValidWalletColor(value: unknown): value is WalletColor {
  return typeof value === 'string' && WALLET_COLOR_SET.has(value);
}
