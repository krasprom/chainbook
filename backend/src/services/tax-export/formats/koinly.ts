// Koinly Universal CSV formatter. Maps the neutral TaxEvent IR into Koinly's
// 12-column schema; Koinly-specific label strings live only here.
import type { TaxEvent, EventKind, EventTag } from '../events.js';
import type { RealizedLine } from '../events.js';

export interface FormatterContext {
  label: string; // wallet label or "all"
  range: string; // "2025" or "from_to" or "all"
}

export interface Formatter {
  id: string;
  pipeline: 'transactions';
  filename: (ctx: FormatterContext) => string;
  build: (events: TaxEvent[]) => { columns: string[]; rows: string[][] };
}
export interface JurisdictionMeta { id: 'us' | 'de' | 'uk' | 'ch'; label: string; enabled: boolean }
// Optional per-wallet breakdown: when present (only meaningful for per-wallet
// scope), the formatter prepends a "Wallet" column resolving line.walletId via
// `labels` (id → wallet label). Off by default — opt-in via the UI toggle.
export interface GainsBuildOptions {
  walletColumn?: { labels: Map<string, string> };
}
export interface GainsFormatter {
  id: string;
  pipeline: 'gains';
  scope: 'per-wallet' | 'per-person';
  matcher: 'fifo' | 'section104' | 'none';
  jurisdiction: JurisdictionMeta;
  filename: (ctx: FormatterContext) => string;
  build: (lines: RealizedLine[], opts?: GainsBuildOptions) => { columns: string[]; rows: string[][] };
}
export type AnyFormatter = Formatter | GainsFormatter;

const COLUMNS = [
  'Date', 'Sent Amount', 'Sent Currency', 'Received Amount', 'Received Currency',
  'Fee Amount', 'Fee Currency', 'Net Worth Amount', 'Net Worth Currency',
  'Label', 'Description', 'TxHash',
];

function koinlyDate(ts: Date): string {
  // 2026-05-14T17:42:55.000Z → 2026-05-14 17:42:55 UTC
  return `${ts.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function koinlyLabel(kind: EventKind, tag: EventTag): string {
  if (kind === 'trade') return 'swap';
  if (kind === 'income' && tag === 'staking_reward') return 'reward';
  if (kind === 'income' && tag === 'interest') return 'interest';
  if (kind === 'deposit' && tag === 'airdrop') return 'airdrop';
  if (kind === 'withdrawal' && tag === 'fee') return 'cost';
  return '';
}

// Trade sorts before its split siblings sharing the same signature.
function kindRank(kind: EventKind): number {
  return kind === 'trade' ? 0 : 1;
}

export const koinly: Formatter = {
  id: 'koinly',
  pipeline: 'transactions',
  filename: (ctx) => `chainbook-koinly-${ctx.label}-${ctx.range}.csv`,
  build(events) {
    const sorted = [...events].sort((a, b) =>
      a.ts.getTime() - b.ts.getTime()
      || a.txHash.localeCompare(b.txHash)
      || kindRank(a.kind) - kindRank(b.kind));

    const rows = sorted.map((e) => [
      koinlyDate(e.ts),
      e.sent?.amount ?? '', e.sent?.currency ?? '',
      e.received?.amount ?? '', e.received?.currency ?? '',
      e.fee?.amount ?? '', e.fee?.currency ?? '',
      e.netWorthUsd ?? '', e.netWorthUsd ? 'USD' : '',
      koinlyLabel(e.kind, e.tag),
      e.counterparty ? `${e.sourceType} · ${e.counterparty}` : e.sourceType,
      e.txHash,
    ]);

    return { columns: COLUMNS, rows };
  },
};
