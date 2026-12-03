# Activity Log — design

> Date: 2026-06-25
> Status: approved, ready for implementation plan
> Task: TASK.md #3 ("Логи активности в Settings")

## Purpose

A new **Activity Log** tab in user-facing Settings where a client can see, in
plain language, what happened with their own operations — sync, prices, DeFi
discovery — and attach it to a support ticket. This is **self-service
troubleshooting**, not operator debugging.

Critically: the log is **client-facing**, so it is NOT a raw `console.*` stream.
Every line is sanitized — built from a typed event template, never from a raw
error string — so vendor names and secrets cannot leak by construction.

## Decisions (locked)

| Question | Decision |
|---|---|
| Where | New tab in user Settings, strictly per-user (`where user_id = me`) |
| Storage | Postgres table `app_logs` |
| What we log (MVP) | Sync + prices + DeFi-discovery events |
| Retention | Time-based: keep `APP_LOGS_RETENTION_DAYS` (default 30) days |
| Cleanup trigger | Lazy, on write (~every 100th insert) — no cron/background timer |
| Export | Both: Copy-to-clipboard and Download `.txt` |
| Vendor disclosure | Neutral role labels, not brand names (see below) |
| FAQ | New `#activity-log` entry; also de-brand the existing Helius mention |

## Architecture & data flow

Logging happens **only from code that already holds `userId`** — the body of
`syncWallet(userId, walletId, …)` (confirmed signature at
`backend/src/services/sync.ts:104`). Adapters (`prices`, `kamino`, `meteora`,
`jupiter`) are **not touched**: they're reused and don't know about a user. The
sync orchestrator logs their *outcomes* instead (e.g. "prices: provider
throttled, N rows unpriced"). This avoids threading user context through
adapters or introducing AsyncLocalStorage — out of scope for the MVP.

```
syncWallet(userId, walletId)
  → clientLog(userId, walletId, { kind: 'sync_started', wallet })
  → ... helius / normalize / prices / defi ...
  → clientLog(userId, walletId, { kind: 'sync_completed', transfersFound, newTransfers })
       on error paths: provider_rate_limited / provider_unavailable / defi_unavailable / drift_detected / prices_missing / sync_failed
  → each clientLog: event dictionary → { level, message, context } → INSERT app_logs
       (+ lazy retention sweep on ~every 100th insert)

Settings → LogsTab.vue → GET /api/logs (JWT, where user_id = me)
  → mono table (time, level badge, message, expandable safe context)
  → Copy all  /  Download .txt
```

## Event dictionary & sanitization (core of the feature)

The logger accepts a **typed `LogEvent`** (discriminated union), never free
text. A dictionary maps each event to a safe, human-readable message. Because
the message is assembled from a template plus numeric/enum fields — never from
`err.message`, a URL, or a key — secrets and vendor names cannot leak.

```ts
type ProviderRole = 'history' | 'prices';
type SafeReason = 'rate_limited' | 'provider_unavailable' | 'internal';

type LogEvent =
  | { kind: 'sync_started'; wallet: string }
  | { kind: 'sync_completed'; transfersFound: number; newTransfers: number }
  | { kind: 'sync_failed'; reason: SafeReason }
  | { kind: 'provider_rate_limited'; provider: ProviderRole; droppedCount: number }
  | { kind: 'provider_unavailable'; provider: ProviderRole }
  | { kind: 'defi_unavailable'; protocol: 'Kamino' | 'Meteora' | 'Jupiter' }
  | { kind: 'drift_detected'; driftSol: number }
  | { kind: 'prices_missing'; count: number };

clientLog(userId, walletId, event); // dictionary → { level, message, context } → INSERT
```

### Provider role labels (vendor disambiguation without brands)

The client must be able to tell *which* thing failed (history vs prices) so a
ticket is actionable — but without exposing vendor brands. Each provider gets a
neutral, function-based label.

| Internal vendor | Client-facing label | Used for |
|---|---|---|
| Helius (Wallet/Enhanced/RPC) | **transaction history provider** | wallet history load, sync |
| DefiLlama | **price data provider** | historical / current prices |
| Kamino / Meteora / Jupiter | the protocol name (already public in the UI) | DeFi position discovery |

The label→vendor mapping lives as a code comment in the dictionary module so
support can decode it: `history = Helius`, `prices = DefiLlama`. DeFi protocols
are the exception — their names already appear in the UI as position labels, so
hiding them is pointless.

### Message table

| kind | level | message to client |
|---|---|---|
| `sync_started` | info | `Sync started for wallet {wallet}` |
| `sync_completed` | info | `Sync finished — {transfersFound} transfers scanned, {newTransfers} new` |
| `sync_failed` | error | `Sync could not complete ({reason})` |
| `provider_rate_limited` · prices | warn | `Price data provider was rate-limited; {droppedCount} prices will retry on next sync` |
| `provider_rate_limited` · history | warn | `Transaction history provider was rate-limited; sync will resume on next run` |
| `provider_unavailable` · history | error | `Transaction history provider is temporarily unavailable` |
| `provider_unavailable` · prices | warn | `Price data provider is temporarily unavailable; some prices are missing` |
| `defi_unavailable` | warn | `{protocol} positions could not be loaded this time` |
| `drift_detected` | warn | `Reconstructed balance differs from on-chain by {driftSol} SOL — a resync may help` |
| `prices_missing` | warn | `{count} transfers have no price yet — they will retry on the next sync` |

Internal `HeliusError` / `HeliusBudgetExhaustedError` / DefiLlama 429 are mapped
to a `SafeReason` / `provider_*` event at the sync layer — never passed through
as text.

### `context` (jsonb, expandable detail)

Safe fields only: `walletId`, `signature` (public on-chain), counters. Never a
URL with a key, never a raw error. Rendered behind an expand toggle in the UI.

## Database — table `app_logs`

```
id          uuid pk default gen_random_uuid()
user_id     uuid not null  → fk users(id) on delete cascade
wallet_id   uuid null      → fk wallets(id) on delete set null   -- log outlives wallet delete
level       text not null  -- 'info' | 'warn' | 'error'
event_kind  text not null  -- discriminator from the dictionary (future filtering)
message     text not null  -- already client-safe
context     jsonb null     -- safe fields only
created_at  timestamptz not null default now()
```

- Index `(user_id, created_at desc)` — the only read pattern.
- Drizzle migration `0027_app_logs.sql` (latest on disk is `0026`; docs/context.md's
  "0015" note is stale). Update `meta/_journal.json`.
- Lazy retention: on ~every 100th insert, `DELETE FROM app_logs WHERE created_at
  < now() - INTERVAL 'APP_LOGS_RETENTION_DAYS days'`. Env
  `APP_LOGS_RETENTION_DAYS` default 30.

## API — `routes/logs.ts`

JWT-guarded, strictly `where user_id = req.auth.userId`. No cross-user reads;
operator/global logs (none exist yet) are never exposed here.

- `GET /api/logs?limit=1000&level=&since=` — own rows, reverse-chronological.
- `GET /api/logs/export` — `text/plain` dump for Download (same filter).
- `DELETE /api/logs` — clear own rows (cheap, optional but included).

Zod-validate query params. `limit` capped (e.g. ≤ 5000).

## UI — `LogsTab.vue`

New tab in `components/config/`, alongside Rules / Backup.

- Mono table: `time` · `level` badge (info/warn/error in theme colors) ·
  `message` · expandable `context`.
- Filter by level + client-side text search over loaded rows.
- **Copy all** (clipboard) and **Download .txt** buttons — "attach to a ticket".
- Empty state: `No activity logged yet — run a sync to see events here`.
- Monospace, matching existing config tabs. No `font-style: italic`.

## FAQ

New `#activity-log` entry in `FaqView.vue`: what the tab shows, how to attach it
to a ticket, and what the provider role labels mean (in neutral terms). Also
de-brand the existing line at `FaqView.vue:324` that currently names "Helius
rate-limit" — it leaks the vendor into the client UI, exactly what this feature
hides.

## Testing (TDD)

- **Dictionary (core safety test):** each `LogEvent` → expected `message` /
  `level`; assert NO vendor brand ("Helius", "DefiLlama", "coins.llama.fi") and
  no secret-shaped substring appears in any rendered message.
- **Lazy retention:** rows older than the window are deleted, fresh rows survive.
- **API isolation:** `GET /api/logs` returns only the caller's rows
  (cross-user leakage test).
- **`clientLog` write:** a sync event produces exactly one row with the expected
  shape.

## Out of scope (MVP)

- AsyncLocalStorage / blind `console.*` capture (would leak vendor + secrets).
- Live tail / SSE.
- Operator-wide log view (this is per-user only).
- Rate-limiting log writes (revisit if active wallets bloat the table — but
  typed events from sync are low-volume, so deferred).
- Logging auth / import-export events (deferred to a later iteration).
```
