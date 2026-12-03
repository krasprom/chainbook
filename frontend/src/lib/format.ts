/**
 * Money formatting helpers. Use the same locale ("en-US") everywhere so
 * thousand separators are always commas, regardless of the user's browser.
 */

const fmt0 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const fmt2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt4 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });

/** Format a USD amount with adaptive precision and grouped thousands. */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const body = abs >= 100 ? fmt0.format(abs) : abs >= 1 ? fmt2.format(abs) : fmt4.format(abs);
  return `${sign}$${body}`;
}

/**
 * Compact USD format with K/M/B/T/Q suffixes for values ≥ $1M.
 * Used in table cells where wide numbers blow up column widths — and
 * for catching nonsense scam-token sums like "$15.9Q" (which surface
 * when a malicious airdrop reports an impossible priceUsd × amount).
 * Below $1M falls through to the regular `formatUsd` so cents stay
 * legible.
 */
const SUFFIXES: Array<[number, string]> = [
  [1e15, 'Q'], // quadrillion
  [1e12, 'T'], // trillion
  [1e9, 'B'],
  [1e6, 'M'],
];
export function formatUsdCompact(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 1e6) return formatUsd(value);
  const sign = value < 0 ? '-' : '';
  for (const [scale, suffix] of SUFFIXES) {
    if (abs >= scale) {
      const scaled = abs / scale;
      // Two significant digits past the decimal up to $999.99B, one for
      // bigger so the cell stays tight.
      const body = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(2);
      return `${sign}$${body}${suffix}`;
    }
  }
  return formatUsd(value); // unreachable, makes TS happy
}
