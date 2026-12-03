/**
 * 20 predefined wallet colours, mirrored from the backend list.
 * Hex values are picked to read well on the white/cream theme — every `fg`
 * clears WCAG ~3.5:1 against white so labels and account rings stay legible.
 * The naturally-light hues (yellow/lime/amber/green) use a darker 700-shade
 * for that reason; see migration 0016 which re-points existing assignments.
 */
export interface WalletColor {
  name: string;
  /** Solid fill / dot. */
  fg: string;
  /** Tinted soft background for badges/highlights. */
  bg: string;
}

export const WALLET_COLORS: ReadonlyArray<WalletColor> = [
  { name: 'slate',   fg: '#64748b', bg: 'rgba(100,116,139,0.12)' },
  { name: 'gray',    fg: '#6b7280', bg: 'rgba(107,114,128,0.12)' },
  { name: 'zinc',    fg: '#71717a', bg: 'rgba(113,113,122,0.12)' },
  { name: 'red',     fg: '#dc2626', bg: 'rgba(220,38,38,0.12)' },
  { name: 'orange',  fg: '#ea580c', bg: 'rgba(234,88,12,0.12)' },
  { name: 'amber',   fg: '#b45309', bg: 'rgba(180,83,9,0.14)' },
  { name: 'yellow',  fg: '#a16207', bg: 'rgba(161,98,7,0.14)' },
  { name: 'lime',    fg: '#4d7c0f', bg: 'rgba(77,124,15,0.14)' },
  { name: 'green',   fg: '#15803d', bg: 'rgba(21,128,61,0.14)' },
  { name: 'emerald', fg: '#059669', bg: 'rgba(5,150,105,0.14)' },
  { name: 'teal',    fg: '#0d9488', bg: 'rgba(13,148,136,0.14)' },
  { name: 'cyan',    fg: '#0891b2', bg: 'rgba(8,145,178,0.14)' },
  { name: 'sky',     fg: '#0284c7', bg: 'rgba(2,132,199,0.14)' },
  { name: 'blue',    fg: '#2563eb', bg: 'rgba(37,99,235,0.14)' },
  { name: 'indigo',  fg: '#4f46e5', bg: 'rgba(79,70,229,0.14)' },
  { name: 'violet',  fg: '#7c3aed', bg: 'rgba(124,58,237,0.14)' },
  { name: 'purple',  fg: '#9333ea', bg: 'rgba(147,51,234,0.14)' },
  { name: 'fuchsia', fg: '#c026d3', bg: 'rgba(192,38,211,0.14)' },
  { name: 'pink',    fg: '#db2777', bg: 'rgba(219,39,119,0.14)' },
  { name: 'rose',    fg: '#e11d48', bg: 'rgba(225,29,72,0.14)' },
];

const BY_NAME = new Map(WALLET_COLORS.map((c) => [c.name, c] as const));

export function colorFor(name: string | null | undefined): WalletColor {
  if (name) {
    const found = BY_NAME.get(name);
    if (found) return found;
  }
  return WALLET_COLORS[0]!;
}

/**
 * Compact 1-3 character abbreviation of a wallet label, suitable for the
 * Wallet column in the transfers table.
 *
 *   "Withdraw"      → "WI"
 *   "Cold Storage"  → "CS"
 *   "Main wallet 2" → "MW"
 *   "kolibrio"      → "KO"
 */
export function abbreviateLabel(label: string | null | undefined): string {
  if (!label) return '—';
  // Encrypted/locked labels arrive as the "🔒 …" placeholder from displayLabel —
  // there's no real name to abbreviate, so show a clean lock rather than a
  // chopped-emoji initial.
  if (label.startsWith('🔒')) return '🔒';
  const words = label.trim().split(/[\s_\-/]+/).filter(Boolean);
  if (words.length === 0) return '—';
  // Slice by code points, not UTF-16 code units, so a leading emoji (e.g. the
  // "🔒" lock placeholder when a label is encrypted/locked) isn't cut mid-
  // surrogate into a "�". `[...str]` iterates whole code points.
  if (words.length === 1) return [...words[0]!].slice(0, 2).join('').toUpperCase();
  return words
    .slice(0, 3)
    .map((w) => [...w][0] ?? '')
    .join('')
    .toUpperCase();
}
