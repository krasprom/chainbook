import { z } from 'zod';

// Boundary validators for query/path params that flow straight into Drizzle/pg.
// Postgres throws on malformed input (non-uuid into a uuid column, an Invalid
// Date serialized for a timestamptz column, a non-numeric string into numeric),
// and because Express 4 doesn't route async-handler rejections to the error
// middleware, an unvalidated bad param becomes an unhandled rejection. Validate
// here and return 400 instead.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export class ParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParamError';
  }
}

// Parse a required uuid path param (e.g. `:id`). Throws ParamError (→ 400) when
// missing or malformed, so it never reaches a uuid column as a bad string.
export function requireUuidParam(value: string | undefined, name = 'id'): string {
  if (!isUuid(value)) throw new ParamError(`Invalid ${name}: expected a UUID`);
  return value;
}

// Parse an optional uuid query param. Returns undefined when absent; throws on
// a present-but-malformed value.
export function optionalUuidQuery(value: unknown, name: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!isUuid(value)) throw new ParamError(`Invalid ${name}: expected a UUID`);
  return value;
}

// Matches a bare calendar date with no time component (what DateRangePicker
// emits via toISOString().slice(0,10), e.g. "2026-06-30").
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Parse an optional date query param. Returns undefined when absent; throws on
// an unparseable value (`new Date('zzz')` → Invalid Date) before it can be
// serialized for a timestamptz column.
//
// `endOfDayIfDateOnly` is for INCLUSIVE upper bounds (dateTo). A date-only
// string parses to midnight UTC, so `blockTime <= 2026-06-30` would exclude
// everything ON June 30 — the user selecting "up to the 30th" loses the whole
// last day. With the option set, a date-only upper bound is snapped to
// 23:59:59.999 UTC so the last day is inclusive. A full timestamp is left exact.
export function optionalDateQuery(
  value: unknown,
  name: string,
  opts?: { endOfDayIfDateOnly?: boolean },
): Date | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new ParamError(`Invalid ${name}: expected a date string`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ParamError(`Invalid ${name}: not a valid date`);
  if (opts?.endOfDayIfDateOnly && DATE_ONLY_RE.test(value)) {
    d.setUTCHours(23, 59, 59, 999);
  }
  return d;
}

// Parse an optional decimal query param (e.g. amount filters). Returns the
// canonical numeric string when valid; throws on non-numeric input before it
// reaches a numeric column.
export function optionalDecimalQuery(value: unknown, name: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new ParamError(`Invalid ${name}: expected a number`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new ParamError(`Invalid ${name}: not a finite number`);
  return value;
}

// Map a thrown validation error to a 400 response. Returns true if it handled
// the error (caller should stop), false otherwise (caller should rethrow / 500).
export function handleParamError(err: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }): boolean {
  if (err instanceof ParamError) {
    res.status(400).json({ error: err.message });
    return true;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: 'Validation failed', details: err.errors });
    return true;
  }
  return false;
}
