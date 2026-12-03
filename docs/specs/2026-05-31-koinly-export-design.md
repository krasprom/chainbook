# Tax-export engine — design (Koinly Universal CSV first format)

> Status: approved design, ready for implementation plan.
> Date: 2026-05-31.
> Scope: pluggable report/tax-export engine in the backend, with **Koinly
> Universal CSV** as the first concrete format. Future iterations add other
> formats (CoinTracker, IRS Form 8949, …) without touching the extraction layer.

## Goal

Let a user download their on-chain ledger as a tax-tool-importable file. The
first target is Koinly's Universal CSV — the de-facto import standard also
accepted by CoinTracker / TurboTax. The unique value vs competitors: we supply
`Net Worth` (USD valuation) for long-tail SPL tokens Koinly itself can't price.

This is built as a **report-engine** (not a one-off Koinly exporter) because
follow-up iterations will add more formats. The extraction + normalization of
the ledger into a format-neutral intermediate representation is the reusable
core; each format is a thin pluggable formatter.

## Decisions (locked during brainstorming)

- **Entry point:** `ReportsView` (currently a placeholder for "tax-ready CSVs").
  Form = format + period (tax year OR custom date range) + wallet multi-select.
- **Engine, not single exporter:** pluggable formats via a registry. Koinly is
  format #1.
- **Multi-mint transactions:** *split* — the largest USD out↔in pair becomes one
  `trade`; every remaining net leg becomes its own `deposit`/`withdrawal` row
  with the same `TxHash`. Lossless.
- **Net Worth source:** stored historical `price_usd` where present; stablecoins
  pinned to `$1`; blank where NULL (Koinly falls back to its own market data).
  No external price backfill at export time in v1.

## Architecture

Three layers behind well-defined interfaces:

```
routes/reports.ts        ─ zod validation + format selection + streaming
        │
services/tax-export/
  ├── extract.ts         ─ transfers (by filter) → group by signature
  │                        → net per mint → TaxEvent[]   (format-NEUTRAL IR)
  ├── events.ts          ─ TaxEvent types + canonical EventKind + classifier
  │                        (transfers.type → EventKind + tag)
  ├── formats/
  │   ├── registry.ts    ─ Map<formatId, Formatter>
  │   └── koinly.ts      ─ TaxEvent[] → { columns, rows }   (first format)
  └── csv.ts             ─ generic { columns, rows } → CSV string (RFC 4180)
```

`extract.ts` knows nothing about Koinly. It emits the neutral `TaxEvent[]` IR.
Each format implements `Formatter` and registers in `registry.ts`. Adding a new
format = a new file in `formats/` + one registry line; the extraction and
collapse logic is untouched. `csv.ts` is also generic — any formatter's
`{columns, rows}` serializes through it.

Routes stay thin (validation + delegation), matching the project convention.

## Intermediate representation (IR)

```
EventKind = 'trade' | 'deposit' | 'withdrawal' | 'income' | 'fee_only'

TaxEvent {
  ts: Date
  kind: EventKind
  sent?:     { amount: string; currency: string; mint: string }
  received?: { amount: string; currency: string; mint: string }
  fee?:      { amount: string; currency: string }
  netWorthUsd?: string          // present only when we are confident
  sourceType: string            // raw transfers.type (SWAP / STAKE_REWARD / …)
  tag?: 'staking_reward' | 'airdrop' | 'bridge' | 'interest' | 'fee' | null
  counterparty?: string         // resolved label or address — for Description
  txHash: string
}
```

`EventKind` + `tag` are the format-neutral semantic denominator. Each format maps
them into its own vocabulary; the Koinly label *strings* live only in
`formats/koinly.ts`.

## Extraction algorithm (`extract.ts`)

1. Select rows by filter (`userId`, `walletIds`, `dateFrom`/`dateTo`), excluding
   `is_spam` / `is_blocked` / `visible=false`. Keep `is_rent_overhead` and `FEE`
   (real fee movement).
2. Group rows by `signature`.
3. Within a group, net per `(mint, direction)`: sum `amount` signed, collapse
   SOL+wSOL (same set as `COLLAPSIBLE_TYPES`). Produce `netOut[]`, `netIn[]`
   (mints with non-zero net) and a separate native-SOL fee/rent leg → `fee`.
4. Build events (split rule):
   - 1 out + 1 in → one `trade`.
   - in only → `deposit` (or `income` when `sourceType`/`tag` is income-bearing).
   - out only → `withdrawal`.
   - >2 assets → largest USD out↔in pair → `trade`; each remaining net leg →
     its own `deposit`/`withdrawal` with the same `txHash` (lossless split).
5. `netWorthUsd` for a `trade` taken from whichever side has a known price
   (stable-pin → $1, else stored `price_usd`); blank when neither side priced.

Pure function over an array of rows — unit-testable with fixtures, no DB.

The extractor also accumulates **caveats** (rows with no price, ambiguous
symbols, >2-asset events, count of skipped spam/blocked). Caveats are surfaced
out-of-band (see route), never injected into the CSV body — Koinly has no
comment-row support.

## Label mapping (two stages)

### Stage 1 — `events.ts` (neutral): `sourceType` → `EventKind` + `tag`

| `transfers.type` | EventKind | `tag` |
| --- | --- | --- |
| `SWAP` | `trade` | `null` |
| `TRANSFER` | deposit/withdrawal (by direction) | `null` |
| `STAKE`, `UNSTAKE`, `WITHDRAW_STAKE` | deposit/withdrawal | `null` (own stake account = neutral transfer) |
| `STAKE_REWARD`, `REWARD`\* | `income` | `staking_reward` |
| `BRIDGE`, `WORMHOLE`, `MAYAN`, `MAYAN_FINANCE`, `DEBRIDGE`, `ALLBRIDGE`, `PORTAL`, `PORTAL_BRIDGE` | deposit/withdrawal | `bridge` |
| `DEPOSIT`, `WITHDRAW` (DeFi) | deposit/withdrawal | `null` |
| `NFT_SALE` | `trade` | `null` |
| `FEE`, `*_LOOKUP_TABLE`, `is_rent_overhead` | `fee_only` | `fee` |
| `UNKNOWN`, `INITIALIZE_ACCOUNT`, `CREATE_ACCOUNT`, `APPROVE`, `REVOKE`, other | deposit/withdrawal/trade (by structure) | `null` |

\* `STAKE_REWARD` is not produced yet (it depends on the round-1 `getInflationReward`
feature); the row is here ahead of time so reward ingestion maps correctly with
no export change.

### Stage 2 — `formats/koinly.ts`: `(EventKind, tag)` → Koinly Label

| EventKind | tag | Koinly Label |
| --- | --- | --- |
| `trade` | — | `swap` |
| `income` | `staking_reward` | `reward` |
| `income` | `interest` | `interest` |
| `deposit` | `airdrop` | `airdrop` |
| `deposit`/`withdrawal` | `bridge` | *(blank)* — Koinly pairs the two bridge sides as a transfer |
| `deposit`/`withdrawal` | `null` | *(blank)* — deposit/withdrawal; two tracked wallets → Koinly auto-matches internal transfer |
| `fee_only` | `fee` | *(blank, into Fee columns)* |

Principle: blank is a deliberate signal to let Koinly use its own
deposit/withdrawal/auto-transfer logic — not data loss. We set an explicit Label
only where we are confident of the **tax** semantics (`swap`, `reward`,
`airdrop`). Ambiguous cases (`BURN`→disposal, `STAKE` taxability) stay blank in
v1; the user re-tags in Koinly. Better blank than a wrong tax label.

## CSV serialization

### Generic `csv.ts`

`toCsv(columns: string[], rows: string[][]): string`

- RFC 4180 escaping: wrap a value in `"..."` if it contains `,`, `"`, `\n` or
  `\r`; double internal `"`.
- Row separator `\r\n` (Koinly/Excel-friendly).
- Numbers are pre-formatted by the formatter; `csv.ts` only handles strings,
  never rounds.
- No BOM (Koinly parses UTF-8 without BOM; a BOM corrupts the header).

### `formats/koinly.ts`

Implements `Formatter`:
```
{ id: 'koinly',
  filename: (ctx) => `chainbook-koinly-${ctx.label}-${ctx.range}.csv`,
  build(events: TaxEvent[]): { columns: string[]; rows: string[][] } }
```

Fixed 12-column header, exact order (Koinly matches by name):
```
Date, Sent Amount, Sent Currency, Received Amount, Received Currency,
Fee Amount, Fee Currency, Net Worth Amount, Net Worth Currency,
Label, Description, TxHash
```

Per-event mapping:

| Column | Source | Format rule |
| --- | --- | --- |
| `Date` | `event.ts` | `YYYY-MM-DD HH:MM:SS UTC` (always UTC) |
| `Sent Amount` / `Sent Currency` | `event.sent` | amount full precision (no rounding); currency = `symbol`, fallback short-mint `mint.slice(0,4)…` |
| `Received Amount` / `Received Currency` | `event.received` | same |
| `Fee Amount` / `Fee Currency` | `event.fee` | usually `SOL` |
| `Net Worth Amount` / `Net Worth Currency` | `event.netWorthUsd` | value + `USD` if present; else both blank |
| `Label` | stage-2 `(kind, tag)` | blank allowed |
| `Description` | `sourceType` + `counterparty` | e.g. `SWAP · Jupiter v6` |
| `TxHash` | `event.txHash` | same for split rows of one tx (Koinly allows it) |

- Row order: chronological ascending by `ts` (Koinly builds cost-basis lots
  oldest→newest), tie-break by `txHash`; within one signature's split, `trade`
  first then remaining deposit/withdrawal rows.
- Currency collisions: for non-verified tokens with a duplicate `symbol`, Koinly
  may price the wrong token by symbol — this is exactly why we keep `Net Worth`
  (our valuation overrides Koinly's guess). Where `Net Worth` is blank and the
  symbol is ambiguous, it is an explicit best-effort caveat.
- `ctx` (filename context) comes from the route: `label` = "all" or the single
  wallet's label; `range` = `2025` or `YYYY-MM-DD_YYYY-MM-DD`.

Pure function `TaxEvent[] → {columns, rows}` — tested with fixtures, no DB/HTTP.

## Route — `routes/reports.ts`

```
GET /api/reports/export?format=koinly&year=2025&walletIds=<uuid,uuid>&from=&to=
```

Mounted as `app.use('/api/reports', authMiddleware, reportsRoutes)`.

Validation (zod):
- `format` — `z.enum([...registry.keys()])`, default `'koinly'`; unknown → 400.
- Period: either `year` (int) OR `from`/`to` (ISO date). `year=2025` expands to
  `[2025-01-01T00:00:00Z, 2026-01-01T00:00:00Z)`. Both specified → 400. Neither →
  whole history (no date bounds).
- `walletIds` — CSV of uuids; empty = all the user's wallets. Each id checked for
  ownership by `userId` (as in transfers/backup); foreign → 403.

Flow: `extract(userId, filter)` → `TaxEvent[]` → `registry.get(format).build(events)`
→ `toCsv(...)`.

Streaming (backup.ts pattern):
```
Content-Type: text/csv; charset=utf-8
Content-Disposition: attachment; filename="<formatter.filename(ctx)>"
Cache-Control: no-store
X-Chainbook-Caveats: <count>
```
Body via `res.end(buffer)`. Not gzipped (CSV is small; Koinly ingests plain).

Caveats: surfaced out-of-band, never in the CSV body. Count in the header; and
`?format=koinly&caveats=1` returns JSON `{ caveats: [...] }` instead of a file so
the UI can show them before download. (Differs from `SnapshotView`, where caveats
are inline comment rows — that artefact targets an accountant; here the parser
Koinly is strict.)

Errors: zod → 400 with details; internal → 500 + `console.error`. Empty result
(0 events) → valid CSV with header only + `X-Chainbook-Caveats: 0` (not an error).

## Frontend — `ReportsView.vue`

Replace the placeholder with a form + caveats preview + download:

```
Reports
  Format:  [ Koinly Universal CSV ▾ ]        ← one option now, ready to grow
  Period:  ( • Tax year [2025 ▾] )           ← radio: year / custom range
           ( ○ Custom range [from]–[to] )
  Wallets: [ WalletMultiSelect (null=all) ]  ← reuse common component
  ⚠ 3 caveats — [show]                       ← fetched before download
  [ ↓ Download CSV ]
```

- Reuse `WalletMultiSelect` (`null = all`) and `DateRangePicker`.
- Format select — native `<select>` (globally styled), one `koinly` option for
  now; adding a format = +1 `<option>`, no new layout.
- Caveats preview: on filter change (debounced) call `?caveats=1`, show count +
  expandable list (warning-tinted `<details>`, like `SnapshotView`). Honest
  artefact — caveats visible *before* download.
- Download: request with JWT (`api/client.ts`), response as `blob`, trigger
  `<a download>` with the name from `Content-Disposition` (same as backup export).
- Empty result: button stays enabled, "0 transactions in this period" note;
  downloads a header-only file (not an error).
- States: loading during request, error line on non-2xx.
- No new store — component-local `ref` state (no need to persist between sessions,
  unlike dashboard filters).

## Testing

Vitest, project convention: pure functions tested with fixtures, no DB/HTTP.

Unit — `extract.ts` (core focus): `TRANSFER in/out`, simple `SWAP`, multi-hop
swap nets to 1 out + 1 in, SOL+wSOL collapse, split case (1 out + 2 in →
trade + leftover deposit, same `txHash`), `STAKE_REWARD` → income/`staking_reward`,
bridge → `tag=bridge`, rent/`FEE` → into `fee`, spam/blocked/invisible excluded,
stable-pin `$1` vs missing price → blank + caveat.

Unit — `formats/koinly.ts`: header + column order, `(kind, tag)` → Label, UTC
date format, symbol→short-mint fallback, blank Net Worth ⇒ both columns blank,
chronological order + trade before split rows.

Unit — `csv.ts`: escaping (comma/quote/newline → wrapped + doubled quotes),
`\r\n` separator, no BOM.

Unit — `registry`: unknown format absent (route → 400).

Integration — `routes/reports.ts` (supertest): 200 + correct
`Content-Disposition`/`Content-Type`; `year` ⊕ `from/to` → 400; foreign
`walletId` → 403; `?caveats=1` → JSON list, not a file; empty period → header-only
file + `X-Chainbook-Caveats: 0`.

Golden fixture (optional): one realistic signature set (swap, deposit, staking
reward, split) → byte-compare against a reference `.csv` in `tests/fixtures/`.
Catches format regressions on future edits.

Frontend `ReportsView` — no dedicated test (thin form + download wrapper),
per project convention of not testing thin view wrappers.

## Out of scope (v1)

- Formats other than Koinly (CoinTracker, Form 8949) — next iterations; the
  engine is built to accept them.
- External price backfill at export time (Net Worth stays blank where unpriced).
- DeFi position cost-basis (Kamino/Meteora/Jupiter live positions) — the ledger
  export covers wallet transfers only.
- Auto-labeling ambiguous tax events (BURN disposal, stake taxability) — left
  blank for the user to tag in Koinly.
- Persisting the Reports form selection between sessions.
