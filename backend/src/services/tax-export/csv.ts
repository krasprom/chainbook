// Generic RFC-4180 CSV serializer. Knows nothing about tax or Koinly — it just
// turns a columns + rows matrix of pre-formatted strings into a CSV string.

export function toCsv(columns: string[], rows: string[][]): string {
  return [columns, ...rows].map((row) => row.map(escapeCell).join(',')).join('\r\n');
}

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const NUMERIC = /^[-+]?\d*\.?\d+$/;

// Wrap in double quotes only when the value contains a delimiter, quote, or
// newline; internal quotes are doubled. No BOM (Koinly chokes on a BOM header).
// Guard against CSV formula injection: prefix an apostrophe to cells starting
// with = + - @ tab or CR so spreadsheet apps don't evaluate them as formulas.
// Genuine numbers (including negatives) are exempt so Koinly still parses amounts.
function escapeCell(value: string): string {
  let v = value;
  if (FORMULA_TRIGGER.test(v) && !NUMERIC.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
