// IRS/DE calendar rule: holding period starts the day AFTER acquisition; the
// >1-year tax line (US long-term, DE §23 steuerfrei) needs acquired+1y+1d.
export function isLongTerm(acquired: Date, disposed: Date): boolean {
  const threshold = Date.UTC(acquired.getUTCFullYear() + 1, acquired.getUTCMonth(), acquired.getUTCDate() + 1);
  return disposed.getTime() >= threshold;
}
export function heldDays(acquired: Date, disposed: Date): number {
  const ms = Date.UTC(disposed.getUTCFullYear(), disposed.getUTCMonth(), disposed.getUTCDate())
    - Date.UTC(acquired.getUTCFullYear(), acquired.getUTCMonth(), acquired.getUTCDate());
  return Math.round(ms / 86_400_000);
}
