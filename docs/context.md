# Project context — full onboarding

> The TL;DR a returning or new contributor needs to be productive in 5 minutes. See the other `docs/*.md` for depth on specific subsystems.

---

## What Chainbook is

Personal accounting for Solana wallets. The user connects one or many Solana addresses, the app pulls every on-chain transfer, classifies and labels each leg, prices it in USD at the block time, and stitches the result into a single ledger across wallets. Goal: replace the pain of reading Solscan when more than five things happen in a transaction, and let the user attach the human context Solscan can never know — wallet labels, contact names, categories, free-form notes.

**Live:** https://chainbook.me
**Repo:** https://github.com/krasprom/chainbook
**Owner:** Leonid (admin@example.com)

---

## Stack

| Layer | Tools |
|-------|-------|
| Frontend | Vue 3 (Composition API + `<script setup>`) + Vite 6 + Pinia + Vue Router. Inter sans-serif everywhere; JetBrains Mono for `.mono` and note rows. No serif. |
| Backend | Express 4 + TypeScript (ESM, strict, `noUncheckedIndexedAccess`) + Drizzle ORM + Postgres 16 + zod for input validation. JWT (HS256, no `expiresIn` yet). |
| On-chain data | Helius Enhanced API + DAS RPC. DefiLlama historical prices. |
| Test | Vitest with PGlite (in-process Postgres-WASM) for integration; raw fixtures in `examples/` for normalize/schema. |

---

## Feature inventory (what the product does today)

1. **Multi-wallet ledger.** Track many Solana addresses under one account; chronological feed merged across wallets. Required label + 20-color palette per wallet. Wallet pill in the table is a small rounded square + abbreviated label; hover shows full label + address.
2. **Smart classification.** `TRANSFER`, `SWAP`, `STAKE`, `UNSTAKE_*`, `BRIDGE`, `INITIALIZE_ACCOUNT`, `BURN`, `FEE`, plus the rest of Helius's enum. UNKNOWN is reclassified at sync time into BRIDGE or vanilla TRANSFER when program-id evidence is strong (`lib/unknown-tx-classifier.ts`); a backfill route `POST /api/sync/reclassify-unknown` reapplies it to historical rows.
3. **SWAP collapse.** Multi-leg SWAP is shown as exactly two rows labelled **SWAP IN** and **SWAP OUT**, with USD values that match because the swap defines the rate. SOL ≡ wSOL: same-direction legs deduped via `max(|a|,|b|)`, opposite-direction summed. Click expands all legs.
4. **Counterparty resolution chain.** contacts → curated `known_addresses` (30+ Solana protocols) → `tx.source` enum mapping → raw address fallback.
5. **Anti-spoofing.** 4-tier address-poisoning detector + dust-spray (≤100 lamports SOL from unknown sender). Trusted set = my wallets + my contacts + outgoing peers + significant incoming (≥$1).
6. **Block-list.** Manual "never show this counterparty" toggle reachable from every row's 3-dot menu and from the Address Book. `contacts.is_blocked` is the storage; `transfers.is_blocked` is the denormalised flag, recomputed on block-list mutation and at the end of every sync. Hidden by default behind a "Hide blocked" toggle.
7. **Categories + auto-assign.** User builds category trees in Configuration (Balance Sheet by default + custom). Each row has a chip-style picker right after Wallet that lets you assign one **leaf** category. When a counterparty you've already categorised reappears in a sync, the same category is auto-copied. Category column is also a multi-select tree filter with a "Not assigned" sentinel (`__none__`) at the top.
8. **Per-row notes.** Free-form 500-char comment per transfer (`transfers.note`). Surfaces as a faint **monospace** sub-row directly under the transaction (font-weight 300). Searchable via the main filter bar.
9. **Notifications.** In-app feed with 30-second polling; bell icon in the header lights up. Foreground-tab system Notification API push when permission granted. Background mobile Web Push not yet implemented.
10. **Transfer notes + categories + visibility + manual entry** all editable via the per-row 3-dot menu and via the Address Book / Configuration.
11. **Filter UX.** Persisted in `localStorage['chainbook.transfers.filters.v2']`. Components: `TypeMultiSelect` (autocomplete, 30+ predefined types), `DateRangePicker` (presets: Today, last 7d/30d, last 3m/9m/12m, YTD, All time + ad-hoc), `CategoryFilter` (multi-select tree picker + sentinel). Compact amount range. Four toggles inline (Anti-spoofing, Hide blocked, Hide fees, Hide system dust). Reset button right-aligned.
12. **Live USD pricing.** DefiLlama historical at block_time, Intl.NumberFormat with grouped thousands (`$1,234.56`), adaptive precision: 4 decimals < $1, 2 < $100, 0 above. Right-aligned columns.
13. **Onboarding wizard.** Modal pops up when an authenticated user has zero wallets; one focused step (address + label + colour). Per-account dismissal in localStorage.
14. **Identity.** email + password (argon2id, bcrypt fallback), Google, GitHub, Solana wallet (SIWS-style ed25519). Apple was implemented and removed (CHECK still allows the value). Multiple identities per user via `auth_identities`; auto-link on email match. JWT in `localStorage['chainbook.token']`.
15. **Branding.** Custom wordmark `frontend/public/images/chianbook-logo.svg` (32 px in header, 32 px on auth cards, no text duplicate next to it). Light pastel cream theme: bg `#faf9f5`, accent `#92593a`. Single CSS variable for control height (`--control-h: 32px`).

---

## Repo layout

```
solana-chainbook/
├── backend/                       npm workspace
│   ├── src/
│   │   ├── adapters/              helius, normalize, prices, symbols, implied-prices
│   │   ├── db/
│   │   │   ├── schema.ts          single source of truth — Drizzle pgTable defs
│   │   │   ├── drizzle/0000–0009  generated SQL migrations + meta/_journal.json
│   │   │   ├── db.ts              pg pool + drizzle wrapper
│   │   │   └── migrate.ts         programmatic applier (run on deploy)
│   │   ├── lib/                   wallet-colors, tx-source-labels, known-addresses-seed,
│   │   │                          unknown-tx-classifier
│   │   ├── middleware/auth.ts     JWT parser (req.auth = { userId, email })
│   │   ├── routes/                auth, wallets, transfers, contacts, categories,
│   │   │                          category-trees, rules, sync, blocklist
│   │   ├── services/              sync, sync-queue, spam-detector, blocklist,
│   │   │                          known-addresses, rules
│   │   └── index.ts               entry (port 3000 dev, 3001 prod)
│   ├── tests/                     vitest: schema, normalize, symbols, integration, live, …
│   └── .env.example               documents every backend env var
├── frontend/
│   ├── public/images/chianbook-logo.svg   the wordmark, served as-is by Vite
│   ├── src/
│   │   ├── api/                   client.ts (fetch + JWT), auth-providers,
│   │   │                          auth-providers-config, google-gsi
│   │   ├── components/
│   │   │   ├── common/            WalletAddress, TokenAmount, ColorPickerButton,
│   │   │   │                      TabBlock, TypeMultiSelect, DateRangePicker
│   │   │   ├── config/            WalletsTab, AddressBookTab, RulesTab, CategoriesTab
│   │   │   ├── contacts/          ContactDialog
│   │   │   ├── layout/            AppLayout, AppHeader
│   │   │   ├── onboarding/        OnboardingWizard
│   │   │   └── transfers/         TransferTable, TransferRow, TransferFilters,
│   │   │                          TransferPagination, TransferAddModal,
│   │   │                          TransferActionsMenu, TransferNoteDialog,
│   │   │                          TransfersEmptyState, CategoryAssign, CategoryFilter
│   │   ├── composables/           useWallets, useContacts (own-state wrappers over api.client)
│   │   ├── lib/                   format (USD), wallet-colors, errors, transfer-types
│   │   ├── stores/                auth, transfers, categories, dashboard (Pinia)
│   │   ├── styles/main.css        design tokens — control-h, palette, mono helper
│   │   ├── types/api.ts           shared API DTOs
│   │   └── views/                 LoginView, RegisterView, OAuthReturnView, TransfersView,
│   │                              ConfigurationView, DashboardView (placeholder),
│   │                              ReportsView (placeholder)
│   ├── index.html
│   └── vite.config.ts             dev proxy /api → http://localhost:3000
├── docs/                          architecture, business-logic, auth, helius, deployment,
│                                  testing, journal, this file (context)
├── examples/                      api-transfer.json + api-transaction.json (test fixtures)
├── README.md                      product-facing functional description
├── SPEC.md                        long-term plan / phases
├── package.json                   workspace root (concurrently dev, npm migrate, …)
└── docker-compose.yml             local-only Postgres container
```

---

## Workflow conventions (read this before touching anything)


### Branching / merging
- Migration files: when two changes both add `0006_*.sql`, the second needs a number bump and a `_journal.json` edit. Drizzle SQL is written idempotently (`CREATE … IF NOT EXISTS`). After a new migration run `npm run migrate` against the live dev DB.

### Don't-do patterns (learned the hard way)

- **Core никогда не импортирует `modules/**`** (кроме `index.ts`) — только через hooks `module-registry`; тесты рассчитывают, что `createApp()` без аргументов = core без модулей.
- **Никогда не миксуй html одной сборки с assets другой.** Vite-хэши чанков НЕ гарантированно совпадают между двумя сборками одного коммита (runner vs сервер). CI-шаг, доставлявший runner-овские `*.html` поверх серверного dist, положил прод: страницы ссылались на несуществующие чанки, SPA-fallback отдавал на них `200 text/html`, strict MIME check убивал module import — Vue не монтировался, логин был мёртвой статикой. Served-артефакт — всегда ОДНА цельная сборка (`rsync --delete` всего dist). И помни: **`200` от SPA-fallback ≠ «файл существует»** — проверяй `content-type`, не статус.
- **Vite build-env живёт там, где собирают.** Served dist — runner-сборка, поэтому `VITE_*` переменные (например `VITE_GOOGLE_CLIENT_ID`) задаются в workflow-шаге build, а не в серверном `frontend/.env` — иначе фича тихо выпадает из бандла.
- **Никогда `display: flex/grid` на `<td>`.** Сбрасывает `display: table-cell` → `colspan` перестаёт мерджить колонки. Оборачивай содержимое в `<div>`.
- **Никогда `= ANY($1::uuid[])` / `ANY(${arr}::text[])` в drizzle-`sql\`…\``.** JS-массив не байндится как Postgres-массив. С пустым массивом — syntax error (`ANY(()::text[])`); с непустым — silently матчит ничего. Используй `inArray(table.col, ids)` или **two-pass UPDATE** для recompute-функций (clear all → flag matches), см. `services/blocklist.recomputeBlockedForUser`.
- **Не интегрируй balance из `transfers` от −∞.** Если ранние транзакции выпали из sync (pagination cap, edge-case'ы парсера), наивная реконструкция `SUM(amount × sign)` уходит в минус. В `services/dashboard.getTimeseries` для `metric=holdings` всегда anchor через `adapters/onchain-balances.getWalletBalances` (`trueOpening = B_now − D_in`). Последняя точка тогда совпадает с реальным on-chain балансом.
- **Не рендерь Vue-фрагмент с двумя `<tr>` внутри `<tbody>` если второй ряд использует `colspan`.** В некоторых лейаутах `colspan` коллапсирует. Рендерь второй `<tr>` из родителя (`TransferTable`), а не из `TransferRow`.
- **Сбрасывай Pinia-сторы на смену `auth.user.id`.** Иначе `useCategoriesStore`, `useDashboardStore`, onboarding-dismissed flag протекают между аккаунтами в одном браузере. Ресет делает `AppLayout`.
- **Никакого `font-style: italic`** — пользователь убрал везде осознанно.
- **USD-pegged stablecoins пинятся к `1.00` ВЕЗДЕ.** Не доверяй DefiLlama: она отдаёт `0.9998 / 1.0002` или `NULL`. SQL-агрегации (`services/dashboard.ts`), sync-time enrichment (`adapters/prices.ts:USD_STABLE_MINTS`) и backfill (`0010_stablecoin_price_pin.sql`) обязаны держать одинаковый список mint'ов. Когда добавляешь новый stable — обнови все три места.
- **`transfers_dedup_key` обязан включать `amount_raw`.** Helius в одной TX может отдать несколько leg'ов с одинаковыми `(signature, mint, direction, from, to)` но разными `amount` (типичный Jupiter/DFLOW swap: rent ~0.00204 SOL + основной payment к одному и тому же destination ATA). Без amount в unique-ключе второй INSERT молчит на `ON CONFLICT DO NOTHING` — leg теряется. См. `0011_dedup_key_with_amount.sql`. Старые DB до этой миграции имеют дрейф (реконструкция ≠ on-chain), починка — full re-sync кошелька.
- **`wallet-drift` считает по всем legs, не по visibleMask.** `is_spam` / `is_blocked` / `is_rent_overhead` — это лейблы видимости в UI, реальные SOL-движения (например ~2 cents rent на ATA open/close) надо учитывать в реконструкции. Иначе детектор будет cry-wolf на каждом активном кошельке.
- **Никогда не клади Helius source-имена в `from_address`/`to_address`.** Helius возвращает строки вроде `ASSOCIATED_TOKEN_PROGRAM`, `JUPITER`, `TITAN`, `SOLANA_PROGRAM_LIBRARY` в `tx.source` — это **не** валидные base58 pubkey'и. Если положить их в `from_address`, frontend построит сломанную ссылку `solscan.io/account/ASSOCIATED_TOKEN_PROGRAM`. Используй `counterpartyFallback(tx.source)` в `normalize.ts` — он переводит system-программы в канонические IDs, а app-имена в пустую строку. `WalletAddress` на фронте дополнительно валидирует base58 (32–44 chars) перед линком.
- **`hideSwap=true` не значит `type != 'SWAP'`.** Helius re-типизирует INITIALIZE_ACCOUNT / mint-to-fresh-ATA как SWAP, но экономически это **deposit**, не симметричный обмен. Фильтр в `routes/transfers.ts` отрезает только сигнатуры с **обеими** сторонами USD > $1 (sub-select по signature с GROUP BY HAVING SUM(in*price) > 1 AND SUM(out*price) > 1). Асимметричные SWAPs (e.g. 55 JSOL `in` + 0.002 SOL rent `out`) остаются видимыми.
- **`backend/package-lock.json` — отдельный lockfile, и его читают CI и прод.** Они ставят бэкенд через `cd backend && npm install --workspaces=false`, т. е. по `backend/package-lock.json`, а не по корневому. Он протух (с мая без обновлений) → npm резолвил недостающие deps с нуля и 2026-10-05 упал в arborist-баге `Cannot read properties of null (reading 'edgesOut')` на свежих vitest/vite peer-ах — деплой встал. Меняешь deps бэкенда — обнови и его: `cd backend && npm install --package-lock-only --workspaces=false` (именно `--package-lock-only`: полный `npm install` на маке выкидывает linux-only optional-записи).
- **Empty-counterparty tokenTransfers — не дроп.** `normalize.ts` раньше отбрасывал `tt` с пустым `fromUserAccount` / `toUserAccount` как «phantom routing». Skipping only когда **ни одна** сторона не равна wallet'у. Если wallet — одна из сторон и другая пуста (program-owned mint, stake-pool payout, INITIALIZE_ACCOUNT), leg обязательно эмитится с `counterpartyFallback(tx.source)`. Один кошелёк после правки прибавил 90 → 602 transfer'а — столько legs тихо терялось.

### Code style
- TypeScript strict + `noUncheckedIndexedAccess`. Use zod at all input boundaries; never trust raw req body.
- Drizzle helpers (`inArray`, `eq`, `and`, `or`, `gte`, `lte`, `desc`, `ne`, `notInArray`) over hand-rolled SQL.
- Avoid italic `font-style: italic` — user disliked it; it's been stripped everywhere.
- One-line comments only, and only for non-obvious *why*. Never explain *what* the code does.
- Russian for user-facing communication; English for code, comments, doc files, commit messages.

---

## Database schema (current)

Tables and their cardinal relationships:

```
users ─< auth_identities (provider, subject)
users ─< wallets ─< transfers ─< category_assignments >─ categories ─> category_trees ─> users
users ─< contacts        (label, note, is_me, is_suspicious, is_blocked)
users ─< rules           (rule_type, config, enabled)
users ─< sync_status
known_addresses          (curated, no user_id)
token_metadata           (mint × blockchain, no user_id)
```

`transfers` carries the bulk of state: `direction`, `from_address`/`to_address`, `mint`, `symbol`, `amount`/`amount_raw`, `decimals`, `type`, `tx_source`, `price_usd`, `is_spam` + `spam_reason`, `is_rent_overhead`, `is_blocked`, `note`, `visible`, `is_manual`, `raw_data`. Dedup uniqueness: `(signature, wallet_id, mint, direction, from_address, to_address)`.

Migrations live in `backend/src/db/drizzle/`.

---

## API surface (current)

All under `/api`. Auth via `Authorization: Bearer <jwt>` except auth routes themselves and `/api/health`.

```
auth      register login me providers
          google github/{start,callback} wallet/{challenge,verify} oauth-return-fragment
wallets   GET POST PUT DELETE  + POST :id/sync
transfers GET POST PUT DELETE  + GET stats  (rich filter set, see architecture.md)
contacts  GET POST PUT DELETE
blocklist GET POST DELETE :address      (convenience over contacts.is_blocked)
rules     GET PUT
category-trees GET POST PUT DELETE
categories GET POST PUT DELETE
sync      POST  + GET status  + POST reclassify-unknown
```

---

## Local dev quick-start

```bash
# 1. Postgres (docker)
npm run db:up

# 2. Configure backend env
cp backend/.env.example backend/.env
# fill HELIUS_API_KEY at minimum; JWT_SECRET in prod

# 3. Migrate
npm run migrate

# 4. Run both servers
npm run dev     # backend :3000, frontend :5173 (proxies /api → :3000)
```

Common gotchas:
- `EADDRINUSE :3000` or `:5173` → previous dev process is still alive. Kill via `lsof -i :3000 -t | xargs kill`.
- `404` on a newly added route → backend is running stale code. Restart `npm run dev`.
- `PUT /api/transfers/:id { note }` saves but UI shows nothing → check `transfers.note` column exists in your local DB; run `npm run migrate`.

---

## Pending / open

- **Background mobile push** — VAPID + service worker + push subscription persistence. Foreground push already works.
- **JWT TTL** — currently no `expiresIn`. Should cap at maybe 7 days with refresh.
- **Dashboard / Reports** — only placeholder views. Real implementations need aggregation queries + period selectors + CSV/PDF export.
- **Multi-instance backend** — `githubStateCookies` and wallet `challenges` live in process memory. Move to Redis when we scale beyond one node.
- **Apple Sign-In** — code removed. CHECK constraint still permits the value. If we re-enable, restore `services/auth-providers.ts` Apple section + `routes/auth.ts` Apple endpoints + `APPLE_*` envs + `jwk-to-pem` dep.
- **GitHub OAuth in prod** — needs the user to register an OAuth App and put `GITHUB_CLIENT_ID/SECRET` + `API_BASE_URL` into the backend `.env`.

---

## Where to look when

- "How does feature X work?" → `business-logic.md` or `auth.md`.
- "Where does data come from?" → `helius.md`.
