# Caveats detail table + price resolution — design

> Status: approved design, ready for implementation plan.
> Date: 2026-06-01.
> Builds on the tax-export engine (`docs/specs/2026-05-31-koinly-export-design.md`).

## Goal

Make the tax-export caveats actionable and legible. Today caveats are a flat list
of message strings. Replace that with a detail table that shows, per caveat, which
transaction, what date, and which asset it concerns — and, for `no_price` caveats
on recognizable tokens, a per-row "Pull price" action that backfills the missing
historical USD price into the ledger (persistently, so it appears everywhere:
export, dashboard, snapshot).

## Decisions (locked during brainstorming)

- **"Pull price" = persistent backfill**, not preview. A click fetches the DefiLlama
  historical price for the asset at the transaction's blockTime and writes it to
  `transfers.price_usd`. Reuses the existing `prefetchPrices` machinery.
- **Pull button gating = "normal token"**: shown only when the asset has a non-empty
  `symbol` and is not spam. Spam rows are already excluded from the export, so the
  effective signal is "has a symbol". Cheap — no network call in the caveats probe.
- **Per-row action**, not a single bulk button — the user wants to see and resolve
  per transaction/asset.

## Architecture

Three changes across the existing layers, no new modules of significance:

1. **`services/tax-export/events.ts`** — enrich the `Caveat` type with optional
   `date`, `mint`, `symbol`, `resolvable` fields.
2. **`services/tax-export/extract.ts`** — emit `no_price` per `(signature, mint)`
   instead of once per signature; populate the new caveat fields. Thread the
   asset `symbol` through the net map → `NetLeg`.
3. **`services/price-backfill.ts`** — add `resolveTransferPrices(userId, { signature, mint })`
   reusing `prefetchPrices`.
4. **`routes/reports.ts`** — add `POST /api/reports/resolve-price`.
5. **`views/ReportsView.vue`** — render caveats as a detail table with a per-row
   Pull action.

## Caveat data model (`events.ts`)

```ts
export interface Caveat {
  kind: CaveatKind;
  message: string;
  txHash?: string;
  date?: string;          // ISO timestamp of the transaction (event ts)
  mint?: string;          // the asset the caveat concerns
  symbol?: string | null; // for display
  resolvable?: boolean;   // a "Pull price" action is offered for this row
}
```

All new fields are optional and additive — aggregate caveats (`skipped_hidden`)
simply omit them. `CaveatKind` is unchanged.

## Extraction changes (`extract.ts`)

- The per-mint `net` map entry and `NetLeg` gain `symbol: string | null` — the first
  non-empty symbol seen for that mint (independent of the derived `currency`, which
  may be a short-mint fallback).
- `no_price` is emitted **per unpriced net leg** (one per `(signature, mint)`), not
  once per signature. For each `netOut`/`netIn` leg with `usd === null`:
  ```ts
  caveats.push({
    kind: 'no_price',
    message: `No USD price for ${leg.symbol ?? shortMint(leg.mint)}; Net Worth left blank.`,
    txHash: signature,
    date: ts.toISOString(),
    mint: leg.mint,
    symbol: leg.symbol,
    resolvable: !!(leg.symbol && leg.symbol.trim()),
  });
  ```
  `resolvable` is true when the asset has a non-empty symbol. (Spam rows are already
  dropped by the `kept` filter, so the "not spam" half of the gate holds by
  construction.)
- `multi_asset_split` caveats also carry `date: ts.toISOString()`. `ambiguous_symbol`
  carries `symbol`. `skipped_hidden` stays aggregate (no tx/date/asset).
- Existing tests assert `caveats.some(c => c.kind === ...)`, so granularity changes
  do not break them.

## Price resolution service (`price-backfill.ts`)

```ts
export interface ResolvePriceResult { resolved: number; priceUsd?: string }

export async function resolveTransferPrices(
  userId: string,
  args: { signature: string; mint: string },
): Promise<ResolvePriceResult>
```

- Select the user's `transfers` matching `(userId, signature, mint, price_usd IS NULL)`.
  If none → `{ resolved: 0 }`.
- If the mint is a `USD_STABLE_MINTS` member, set `price_usd = '1'` for those rows and
  return `{ resolved, priceUsd: '1' }` (defensive; stables shouldn't reach here since
  they're never `no_price`, but keep the service correct standalone).
- Otherwise build `{ mint, timestamp }` pairs from each row's `blockTime`, call
  `prefetchPrices(pairs, { bucketSeconds: 300 })`, and for each row look up the bucket
  price; where found, `UPDATE transfers.price_usd`. Return the count plus a
  representative `priceUsd` (the first resolved value).
- No price found → `{ resolved: 0 }` (the token genuinely has no DefiLlama history).

This keeps all price logic in `price-backfill.ts` alongside `backfillPricesForWallet`.

## Route (`routes/reports.ts`)

```
POST /api/reports/resolve-price   body: { signature: string, mint: string }
```

- Zod body: `signature` (string, base58-ish length 64–96), `mint` (string, base58
  length 32–44). Invalid → 400.
- Delegate to `resolveTransferPrices(userId, { signature, mint })`.
- `200 { resolved, priceUsd? }` on success (including `resolved: 0` — not an error).
- DB/network failure → `console.error` + 500, matching sibling routes.
- Ownership is implicit: the service filters by `userId`, so another user's rows are
  never touched (a foreign signature/mint simply resolves nothing).

## Frontend table (`ReportsView.vue`)

Replace the flat `<ul>` caveats list (under the existing collapsible "⚠ N caveats —
show/hide" toggle) with a `<table>`:

| Column | Source | Notes |
| --- | --- | --- |
| Type | `kind` → label | `No price` / `Multi-asset split` / `Ambiguous symbol` / `Hidden rows` |
| Date | `caveat.date` → `YYYY-MM-DD` | `—` when absent |
| Asset | `symbol` ?? short-mint ?? `—` | `title=mint` |
| Transaction | `txHash` → `solscan.io/tx/<sig>` | base58-validated link, else `—` |
| Detail | `message` | short text |
| Action | Pull button | only when `kind==='no_price' && resolvable` |

- **Pull action:** `POST /api/reports/resolve-price { signature: txHash, mint }`. While
  in-flight the button is disabled with a spinner. On `resolved > 0` show inline
  "✓ $<priceUsd>" then call the existing `refreshCaveats()` (the row disappears because
  the price is now in the DB). On `resolved === 0` show inline "no price available" and
  disable the button. On error show the inline error text.
- Per-row UI state keyed by `rowKey = txHash + '|' + mint` in a component-local `Map`.
- No new store. Table styling follows existing project tables (e.g. `TimeseriesTable`).
  Honor the don't-do rule: no `display:flex/grid` on `<td>` — wrap cell content in a
  `<div>`.

## Testing

**Backend `extract` (unit, `tax-export-extract.test.ts`):**
- unpriced token WITH symbol → a `no_price` caveat with `resolvable === true` carrying
  `mint`, `symbol`, `date`, `txHash`.
- unpriced token WITHOUT symbol → `resolvable === false`.
- two unpriced mints in one signature → two distinct `no_price` caveats.

**Backend `resolveTransferPrices` (unit, new `tax-export-resolve.test.ts`, pg-mem,
mock `prefetchPrices` via `vi.mock`/`vi.spyOn` as in `prices-prefetch.test.ts`):**
- price found → `transfers.price_usd` updated only for rows matching `(signature, mint)`;
  returns `{ resolved, priceUsd }`; unrelated rows untouched.
- price not found → `{ resolved: 0 }`, no DB change.

**Backend route (integration, `reports-route.test.ts`):**
- invalid `signature`/`mint` → 400.
- valid request with `prefetchPrices` mocked → 200 `{ resolved, priceUsd }`.
- another user's signature → resolves nothing (`resolved: 0`), no cross-user write.

**Frontend** — `ReportsView` is a thin view; no dedicated unit test (project
convention). Manual smoke: unpriced token shows Pull, click fills the price and the
row clears.

## Out of scope

- Bulk "Pull all" button (per-row only this iteration).
- Resolving prices for assets without a symbol or for spam mints.
- Alternative price sources (Jupiter/Birdeye) — DefiLlama historical only, same as the
  rest of the ledger.
- Preview-without-persist mode.
