# Архитектура

## Общий вид

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Browser — Vue 3 + Pinia + Vue Router                                    │
│  • LoginView / RegisterView / OAuthReturnView / Onboarding               │
│  • TransfersView (filters → table → pagination)                          │
│  • ConfigurationView (Wallets / Address Book / Rules / Categories)       │
└────────────────────────────┬─────────────────────────────────────────────┘
                             │ HTTPS  (Caddy → /api/* proxy)
┌────────────────────────────▼─────────────────────────────────────────────┐
│  backend/ — Express + TypeScript (ESM)                                   │
│  • routes/  — auth, wallets, transfers, contacts, rules, …               │
│  • services/  sync, spam-detector, sync-queue, known-addresses, rules    │
│  • adapters/  helius, normalize, prices, symbols                         │
│  • middleware/auth (JWT) + db pool                                       │
└────────┬────────────────────────────────────────┬───────────────────────┘
         │ Drizzle ORM                           │ HTTPS
┌────────▼─────────────┐              ┌──────────▼───────────┐
│  PostgreSQL 16        │              │  Helius API           │
│  schema.ts            │              │   • Wallet API        │
│  drizzle migrations   │              │   • Enhanced API      │
│                       │              │  + DefiLlama prices   │
└───────────────────────┘              └───────────────────────┘
```

## Backend

### Слои

| Папка | Что делает |
|-------|-----------|
| `src/routes/` | Express handlers — валидация (zod), авторизация, делегирование в services. Никакой бизнес-логики тут не должно быть. |
| `src/services/` | Бизнес-логика: `sync.ts` (кошелёк → нормализация → reclassify UNKNOWN → insert → spam pass → blocklist recompute → auto-category), `spam-detector.ts` (address-poisoning + dust spray), `sync-queue.ts` (`p-queue`), `known-addresses.ts` (idempotent seed), `rules.ts` (применение пользовательских display-rules), `blocklist.ts` (hard block-list + `recomputeBlockedForUser`) |
| `src/adapters/` | I/O к внешнему миру: `helius.ts` (HTTP-клиент с двумя auth-режимами), `normalize.ts` (Helius `EnhancedTransaction` → наш `WalletTransfer[]`), `prices.ts` (DefiLlama батчевые запросы), `symbols.ts` (DAS RPC + кэш в `token_metadata`). |
| `src/middleware/auth.ts` | JWT-парсер; кладёт `req.auth = { userId, email }`. |
| `src/db/` | `db.ts` (pg pool + drizzle), `schema.ts` (единый источник правды по схеме), `drizzle/*.sql` (миграции, генерируемые через `drizzle-kit generate`), `migrate.ts` (программный applier для `npm run migrate`). |
| `src/lib/` | Чистые функции и константы: `wallet-colors.ts`, `tx-source-labels.ts`, `known-addresses-seed.ts`, `unknown-tx-classifier.ts` (UNKNOWN → BRIDGE/TRANSFER reclassification). |

### API contract (короткое)

| Метод | Путь | Назначение |
|-------|------|-----------|
| `POST` | `/api/auth/register` `…/login` `…/me` | Email-flow + JWT. |
| `POST` | `/api/auth/google` | Google id_token. |
| `GET` | `/api/auth/github/{start,callback}` | GitHub OAuth code-flow. |
| `POST` | `/api/auth/wallet/{challenge,verify}` | SIWS-style ed25519. |
| `GET` | `/api/auth/providers` | Какие кнопки рендерить — driven by env vars. |
| `GET\|POST\|PUT\|DELETE` | `/api/wallets[/...]` | CRUD кошельков пользователя. |
| `POST` | `/api/wallets/:id/sync` | Принудительный пуш в `sync-queue`. |
| `POST` | `/api/sync/reclassify-unknown` | Бэкфилл: пройти по существующим UNKNOWN tx и переклассифицировать. |
| `GET` | `/api/transfers` | Постранично с фильтрами `walletId`, `types` (CSV), `categoryIds` (CSV + sentinel `__none__` для unassigned), `direction`, `search` (по signature/address/note), `dateFrom/To`, `amountFrom/To`, `visible`, `antiSpam`, `hideBlocked`, `hideRentOverhead`, `hideFee`, `limit≤1000`. |
| `PUT` | `/api/transfers/:id` | Обновить `visible` / `note` / `categoryIds`. |
| `GET\|POST\|PUT\|DELETE` | `/api/contacts[/...]` | Адресная книга. Поддерживает `is_blocked` для block-list. |
| `GET\|POST\|DELETE` | `/api/blocklist[/:address]` | Convenience-маршрут поверх `contacts.is_blocked`. |
| `GET` | `/api/backup/export` | Полный snapshot текущего пользователя в виде `chainbook-backup-*.json.gz` (все wallets/contacts/transfers/categories/rules + привязки + notes; identity не входит). |
| `POST` | `/api/backup/import` | Replace-импорт: raw gzip bytes (`Content-Type: application/gzip`, лимит 100 MB), wipe + insert в одной DB-транзакции. Идентификаторы регенерируются. |
| `GET\|PUT` | `/api/rules` | Display-rules toggles. |
| `GET\|POST\|PUT\|DELETE` | `/api/categories`, `/api/category-trees` | Иерархии категорий. |
| `GET` | `/api/dashboard/holdings` | Текущий снимок: per-mint balance, USD via DefiLlama (TTL=5 мин), `walletIds` per mint, `priceErrors`. Опц. фильтр `walletIds=` (CSV). |
| `GET` | `/api/dashboard/timeseries` | `metric ∈ {holdings, netflow}`, `range ∈ {30D, 3M, 9M, 1Y, ALL}`, опц. `walletIds`, `mints`. Возвращает `series[]` точек `{t, units, usd}` + totals (`startUsd`, `endUsd`, `deltaUsd`, `deltaPct`). |

### Sync flow (одного кошелька)

```
POST /api/wallets/:id/sync
        │
        ▼
sync-queue.enqueue(walletId)        # p-queue, concurrency=1 per user
        │
        ▼
services/sync.ts: runSync(wallet)
        ├─ helius.getTransactionsByAddress(addr, lastBlockTime, …)
        ├─ normalize.normalizeTransactions(txs, { wallet })
        ├─ symbols.prefetchSymbols(mints)            # cached в token_metadata
        ├─ prices.prefetchPrices(mints×blockTimes)   # DefiLlama batched
        ├─ spam-detector.classify(transfers, trustedSet)
        ├─ INSERT INTO transfers ON CONFLICT DO NOTHING (dedup_key)
        └─ recomputeSpamForUser(userId)              # second pass — переоценить
                                                       старые ряды по новой
                                                       trustedSet
```

`SYNC_MAX_PAGES` (env, default 50 = 5 000 tx safety cap) ограничивает глубину.

## Frontend

### Структура

| Папка | Что |
|-------|-----|
| `src/views/` | Роутируемые экраны: Login, Register, OAuthReturn, Transfers, Configuration, Dashboard (placeholder), Reports (placeholder). |
| `src/components/layout/` | `AppLayout` (обёртка для аутентифицированных роутов; рендерит `OnboardingWizard` при пустом `wallets[]`, ресетит `useCategoriesStore` на смену юзера), `AppHeader` (sticky brand + nav + bell + settings + user menu). |
| `src/components/transfers/` | `TransferTable` (с SWAP/SOL+wSOL коллапсом, рендерит note-row после каждого `TransferRow`), `TransferRow`, `TransferFilters`, `TransferPagination`, `TransferAddModal`, `TransferActionsMenu`, `TransfersEmptyState`, `CategoryAssign` (per-row tree picker), `CategoryFilter` (фильтр-аналог с multi-select + sentinel `__none__`), `TransferNoteDialog`. |
| `src/components/config/` | `WalletsTab`, `AddressBookTab`, `RulesTab`, `CategoriesTab` — каждый в формате карточек `<TabBlock>`. |
| `src/components/contacts/` | `ContactDialog` — inline create/edit контрагента из контекстного меню. |
| `src/components/onboarding/` | `OnboardingWizard` — модалка для свежезарегистрированного пользователя. |
| `src/components/common/` | `WalletAddress`, `TokenAmount`, `ColorPickerButton`, `TabBlock`, `TypeMultiSelect`, `DateRangePicker`. |
| `src/components/common/` | `WalletAddress`, `TokenAmount`, `ColorPickerButton`. |
| `src/stores/` | Pinia stores: `auth`, `transfers` (фильтры с persist в localStorage v2), `categories` (lazy fetch с `reset()` на смену юзера). |
| `src/composables/` | Локальные `useWallets`, `useContacts` — обёртки над `api.client` с собственным state. |
| `src/api/` | `client.ts` (fetch wrapper + JWT), `auth-providers.ts` (Google + wallet), `auth-providers-config.ts` (`/api/auth/providers`), `google-gsi.ts`. |
| `src/lib/` | Чистые helpers: `format.ts` (USD), `wallet-colors.ts` (палитра 20 цветов + `colorFor`/`abbreviateLabel`), `errors.ts` (`getErrorMessage`), `transfer-types.ts` (30+ предопределённых tx-типов для multi-select). |

### Маршрутизация

```
/                       → /transfers (redirect)
/login                  public
/register               public
/auth/oauth-return      public  (читает token+user из URL fragment)
/                       AppLayout
  ├─ /transfers         TransfersView
  ├─ /dashboard         DashboardView (placeholder)
  ├─ /reports           ReportsView (placeholder)
  └─ /configuration     ConfigurationView (вкладки: Wallets / Address Book / Rules / Categories)
```

Guard в `router.beforeEach` редиректит неаутентифицированных на `/login?next=…`.

## Database

`backend/src/db/schema.ts` — единственный источник истины. Любое изменение требует:
1. Поправить `schema.ts`.
2. `npx drizzle-kit generate` → новый файл в `src/db/drizzle/`.
3. Дописать запись в `src/db/drizzle/meta/_journal.json`.
4. Прогнать `npm run migrate` локально, проверить.
5. На проде миграцию накатывает `dist/db/migrate.js` в рамках деплоя.

Ключевые таблицы: `users`, `auth_identities`, `wallets`, `transfers` (с `is_spam` / `is_blocked` / `is_rent_overhead` / `note` / `tx_source`), `contacts` (`is_me` / `is_suspicious` / `is_blocked`), `known_addresses`, `token_metadata`, `rules`, `category_trees`, `categories`, `category_assignments`, `sync_status`.

## Design tokens

`frontend/src/styles/main.css` определяет единые design-токены:

- **`--color-bg` / `--color-bg-elev` / `--color-surface` / `--color-surface-2`** — слои фона (cream `#faf9f5` → светлее).
- **`--color-fg` / `--color-fg-muted` / `--color-fg-faint`** — три уровня текста.
- **`--color-accent` (`#92593a`)** + soft / hover / on-accent варианты.
- **`--color-success` / `--color-danger`** + soft варианты.
- **`--color-border` / `--color-border-strong`**.
- **`--control-h: 32px`** — единая высота form-контролов (input / select / textarea / `TypeMultiSelect.trigger` / `DateRangePicker.trigger`). См. [business-logic.md](business-logic.md).

Шрифты: **Inter** (sans-serif) для body+headings, **JetBrains Mono** для `.mono`-классов и note-row. Никаких serif (был раньше Source Serif 4 — убран).

## Backend: сервисы и адаптеры детально

- **`routes/`** — Express handlers (`auth, backup, blocklist, categories, category-trees, contacts, dashboard, rules, sync, transfers, wallets`). Только валидация (zod) + JWT + делегирование. Никакой бизнес-логики. `routes/contacts.ts` плюс `POST /:id/addresses` и `DELETE /:id/addresses/:address` для multi-address контактов; `routes/rules.ts` триггерит `recomputeSpamForUser` после сохранения правила `mark_spam_mint`.
- **`services/`** — бизнес-логика:
  - `sync.ts` + `sync-queue.ts` — главный поток: helius (root + ATA) → normalize → reclassify UNKNOWN → INSERT ON CONFLICT → `spam-detector` → `blocklist` recompute → history-based auto-category (mirror prior assignments by counterparty). Очередь на `p-queue` (concurrency=1 per user).
  - `dashboard.ts` — `getHoldings` (реконструкция per-mint balance из `transfers` + Helius `/balances` enrichment с лого и discovered-ассетами + Kamino-positions enrichment, см. ниже) и `getTimeseries` (bucketised holdings/netflow с anchor на текущий on-chain баланс — `trueOpening = B_now − D_in`, см. don't-do про минусовые балансы; per-bucket Solana epoch range через `lib/solana-epoch`).
  - `rules.ts` — пользовательские правила авто-категоризации (применяются по запросу/триггеру из routes, **не** в sync-pipeline).
  - `backup.ts` — JSON export/import пользовательских данных.
  - `snapshot.ts` — реконструкция holdings на заданную дату (`endOfDay(date)` UTC) с anchored стратегией `balance(D) = B_now − Σ(in after D) + Σ(out after D)`, clamped ≥ 0. Цены — DefiLlama historical, stables pinned. DeFi-позиции out of scope (adapters знают только live state).
  - `wallet-drift.ts` — детектор расхождения реконструированного SOL-баланса с on-chain (порог `DRIFT_THRESHOLD_SOL = 0.05`). UI показывает кнопку Force Resync. Считает по всем legs (включая spam/blocked/rent_overhead — это реальные движения, скрытые только в UI).
  - `identity.ts` — Helius `/v1/wallet/batch-identity` для дружелюбных имён контрагентов (Coinbase, Jupiter v6, домены `.sol`). Кэш 24 ч per-address. Любая ошибка resolve'а — silent fallthrough.
  - `blocklist.ts`, `known-addresses.ts`, `auth-providers.ts` — соответствующие домены.
  - `spam-detector.ts` — anti-spoofing dust heuristic **+** user-curated mint/symbol blocklist (правило `mark_spam_mint`, config `{ mints[], symbols[] }`). Match по mint точный, по symbol — case-insensitive. Bypass'ит dust-window и direction-check: один раз отметил MLDAO как спам — все его legs (in **и** out) flip'аются в `is_spam=true`. `recomputeSpamForUser` теперь сканирует обе direction'ы (раньше только `in`).
- **`modules/validators/`** — опциональный модуль (vote+identity валидатора, две строки `wallets` с `kind`/`validator_id`). `validator-sync.ts` — epoch-cursor sync (не листает vote-tx), `rpc.ts`/`svt.ts`/`trillium.ts`/`jito.ts` — адаптеры (inflation, leader rewards, SVT validators history (block rewards + vote fees с эпохи 334, основной), Trillium CC BY 4.0 (fallback), ClaimStatus PDA для MEV), `reconcile.ts`/`identity-reconcile.ts` — сверка балансов → `VALIDATOR_UNRECONCILED`, `synthetic-rows.ts` (`epoch:<N>:<TYPE>:<addr>`), `routes.ts` (`/api/validators/*`), `timer.ts`, `lock.ts`. Подключается через `createApp({ modules })` и `services/module-registry.ts` (wallet-kind handler, import hook). Frontend: `frontend/src/modules/validators/`. См. `docs/business-logic.md` § Validator accounts.
- **`services/entitlements.ts`** — generic `user_entitlements` (`hasEntitlement(userId, feature)`, admin toggle в `/admin`, `/api/auth/me` → `features`). Lapse = freeze: данные видны, sync/add → `422 validator_requires_plan`.
- **`adapters/`** — I/O наружу:
  - `helius.ts` (+ `helius-types.ts`) — Wallet API `transfers`, Enhanced API `transactions`, `getBalances()` (Wallet API `/balances`, DAS-цены + symbol/logo, 100 credits/запрос — TTL 3 мин в `services/dashboard.ts`), DAS RPC `getAssetBatch`.
  - `ata-transfers.ts` — **второй путь sync**. Wallet-root pagination (Helius/RPC по основному pubkey) **пропускает** SPL-переводы где в `accountKeys` есть только ATA, а не её владелец (например `BvR… → owner's USDC ATA`). Чтобы их вытащить: `getTokenAccountsByOwner` (Token + Token-2022) → `getSignaturesForAddress` per-ATA → Helius Enhanced POST `/v0/transactions`. Дубли с root-sync схлопываются на `dedup_key` при INSERT. MVP: только сейчас открытые ATA; closed ATA (canonical PDA из `(owner, mint)`) — TODO.
  - `normalize.ts` — `EnhancedTransaction` → `WalletTransfer[]`. Когда Helius отдаёт tokenTransfer с пустым `fromUserAccount`/`toUserAccount`, но wallet — другая сторона, leg всё равно эмитится (типичный кейс INITIALIZE_ACCOUNT с минтингом LST в свежую ATA — иначе теряли 55+ JSOL `in` на одном sig). Counterparty fallback идёт через `counterpartyFallback(tx.source)` который маппит известные Helius source-имена (`SYSTEM_PROGRAM`/`TOKEN_PROGRAM`/`ASSOCIATED_TOKEN_PROGRAM`/`STAKE_PROGRAM`/`VOTE_PROGRAM`/`COMPUTE_BUDGET`/`MEMO_PROGRAM`) на канонические program IDs; app-имена (`JUPITER`/`TITAN`/`MAGIC_EDEN`/`SOLANA_PROGRAM_LIBRARY`) → пустая строка (frontend `WalletAddress` рендерит как plain `—`, без сломанной ссылки на solscan).
  - `prices.ts` — DefiLlama батчами (исторические + `fetchCurrent` с in-memory TTL=5 мин).
  - `implied-prices.ts` — USD из swap-leg ratios, когда DefiLlama молчит.
  - `symbols.ts` — DAS RPC + кэш в `token_metadata`.
  - `onchain-balances.ts` — Solana JSON-RPC через Helius (`getBalance` + `getTokenAccountsByOwner` × {Token, Token-2022}), TTL 30 с per-address. Используется только для anchor'а исторической линии графика.
  - `stake-accounts.ts` — обнаружение SOL-стейк-аккаунтов кошелька (нужно для корректной реконструкции SOL-баланса).
  - `kamino.ts` (+ `kamino-types.ts`) — **live** discovery позиций в Kamino: klend obligations, kvault shares, kliquidity (CLMM) strategies, farms staking (KMNO). Без БД, in-memory TTL ~60 с per-wallet. SDK (`@kamino-finance/{klend,kliquidity,farms}-sdk`, ~120 МБ на диске) грузятся **lazy** при первом вызове и кэшируются process-wide — backend startup не страдает, если запрос не трогает Kamino. Управляется env `KAMINO_ENABLED` (default `true`; код читает `!== 'false'` — нужно явно выставить `false` для выключения). Стейблы из позиций пинятся через `USD_STABLE_MINTS`. Borrow-leg в `getNetUsd` flip'ается в минус (нетто-экспозиция). Synthetic-mint префикс `__kamino__:` для obligations без чистого net-баланса.
  - `meteora.ts` (+ `meteora-types.ts`) — **live** discovery позиций в Meteora: DLMM (concentrated bins), DAMM v2 (cp-amm), Stake-for-fee (m3m3) escrows. Same shape as kamino: TTL 60 с, lazy SDK-import (`@meteora-ag/{dlmm,cp-amm-sdk,m3m3}` + bn.js, ~19 МБ суммарно через `createRequire` потому что бандлы CJS). `Promise.allSettled` per branch. Управляется `METEORA_ENABLED` (default `true`, `false` — выключает). Стейблы пинятся через `USD_STABLE_MINTS`; non-stable underlyings топ-апаются `fetchCurrent` в dashboard layer. Out of v1: DAMM v1, Mercurial dynamic-vaults, alpha-vault, farming-sdk — нет per-user discovery API.
  - `jupiter.ts` (+ `jupiter-types.ts`) — **live** discovery позиций в Jupiter: Perpetuals (long / short SOL/BTC/ETH backed by JLP — public HTTP API `https://perps-api.jup.ag/v1/positions`), open Limit Orders (program v2 `j1o2qRpjcyUwEvwtcfhEQefh773ZgjxcVRry7LDqg5X` через `@jup-ag/limit-order-sdk-v2.getAllOpenOrders` + `ownerFilter`), active DCA accounts (program `DCA265…` через `@jup-ag/dca-sdk.DCA.getCurrentByUser`). Same TTL/lazy/Promise.allSettled pattern. Управляется `JUPITER_ENABLED` (default `true`, `false` — выключает); отдельный знок `JUPITER_PERPS_ENABLED` (default `true`) режет только perp-ветку (public API, на случай rate-limit'а — Limit Orders/DCA продолжают работать). Perp `valueUsd` подписан (long > 0, short < 0) — `getNetUsd` чисто нулится для delta-hedged счёта. Collateral (JLP) лежит в кошельке и уже идёт через Helius `/balances` — двойной счёт мы не делаем. Synthetic-mint префикс `__jupiter__:` для perp positions. Out of v1: Value Averaging (нет maintained per-user discovery), Jupiter Lend / Earn, raw JLP holdings (Helius уже их показывает).
  - В `prices.ts` живёт `USD_STABLE_MINTS` set (USDC/USDT/PYUSD/DAI/USDS/USDH/USDG): при sync таких mint'ов `priceUsd` пинится в `1.00`, минуя DefiLlama (oracle drift / NULL). Для legacy-строк есть one-shot миграция `0010_stablecoin_price_pin.sql`. Любые SQL-агрегации USD по этим mint'ам тоже должны coalesce'ить к 1.00 — см. `services/dashboard.ts`.
- **`lib/`** — чистые функции: `wallet-colors.ts`, `tx-source-labels.ts`, `known-addresses-seed.ts` (30+ Solana-протоколов), `unknown-tx-classifier.ts` (UNKNOWN → BRIDGE/TRANSFER на основе program-ids), `solana-epoch.ts` (slot → mainnet epoch с учётом warmup'а; `firstNormalEpoch=14`, `firstNormalSlot=524 256`, `slotsPerEpoch=432 000`).
- **`db/schema.ts`** — единственный источник правды по схеме. Миграции в `db/drizzle/0000–000N_*.sql` + `meta/_journal.json` (текущий хвост — `0015_price_history.sql`). Свежее: `0013_seed_mark_spam_mint` (бэкфил правила существующим юзерам), `0014_fix_helius_source_addresses` (translate `SYSTEM_PROGRAM`/`ASSOCIATED_TOKEN_PROGRAM`/etc. в `transfers.from_address`/`to_address` обратно в реальные program IDs), `0015_price_history` (shared persistent USD-price cache keyed по `(mint, bucket_ts)` — см. `adapters/prices.ts`). На прод накатывает `deploy.sh` через скомпилированный `dist/db/migrate.js`.
- **`middleware/auth.ts`** — JWT (HS256, без `expiresIn` пока). Кладёт `req.auth = { userId, email }`.

## Frontend детально

- **`stores/`** (Pinia): `auth`, `transfers` (фильтры с persist в `localStorage['chainbook.transfers.filters.v2']`), `categories` (lazy fetch), `dashboard` (single-asset фильтры + range/metric/unit, persist `localStorage['chainbook.dashboard.filters.v2']`, миграция из v1; AbortController per endpoint; reset on `auth.user.id` change).
- **`components/transfers/`** — основной экран: `TransferTable` (net-коллапс мульти-leg групп через `COLLAPSIBLE_TYPES = { SWAP, FLASH_REPAY_RESERVE_LIQUIDITY, FLASH_BORROW_RESERVE_LIQUIDITY }`, SOL+wSOL коллапс, рендерит note-row после `TransferRow`), `TransferFilters`, `TransferActionsMenu`, `CategoryAssign`, `CategoryFilter`.
- **`components/dashboard/`** — `KpiStrip` (Total USD / Δ Period / Holdings / Wallets), `DashboardFilterBar` (range 30D/3M/9M/1Y/All, wallet multi-select, asset single-select, Holdings|Net flow, Units|USD), `HoldingsChart` (vue-echarts canvas-renderer, single-line/signed-bars, без DataZoom, Y в native units или USD), `TimeseriesTable` (per-bucket: `#`, Date, Solana Epoch range, Balance/NetFlow, Δ vs prev; reverse-chronological), `DefiPositionsCard` (DeFi-tab: 2-колоночный grid с per-protocol cards — Kamino lending карточки с LTV-gauge и deposits/borrows, Kamino Vaults/CLMM/Farms, Meteora DLMM/DAMM v2/m3m3, Jupiter Perp/Limit/DCA; Meteora и Jupiter всегда видны с empty-state «No positions yet», Kamino только при наличии позиций).
- **`components/common/`** — `TypeMultiSelect`, `WalletMultiSelect` (multi, dot+label, `null = все`), `AssetSelect` (single, группы SOL/Stablecoins/Held now/Discovered/Historical, лого через `Holding.logoUri` от Helius), `DateRangePicker`, `WalletAddress` (валидирует base58 32–44 chars перед оборачиванием в solscan-ссылку; не-pubkey строки рендерит plain), `TokenAmount`, `ColorPickerButton`, `TabBlock`.
- **`components/layout/`** — `AppLayout` (общий контейнер, делает Pinia-reset при смене `auth.user.id` — см. don't-do) + `AppHeader`.
- **`components/config/`** — табы Settings: `WalletsTab`, `CategoriesTab`, `AddressBookTab` (per-contact chip-list дополнительных адресов с inline-input «+ add address»), `RulesTab` (включает редактор `mark_spam_mint` — CSV-инпуты Symbols и Mints), `BackupTab`.
- **`components/contacts/`** — `ContactDialog` (модалка для label/цвет контрагента; общий address-book живёт в `config/AddressBookTab.vue`).
- **`components/auth/`** — `SolanaWalletPicker` (модалка выбора кошелька через Wallet Standard discovery — `@wallet-standard/app` + `@solana/wallet-standard-features`; слушает register/unregister события, многие расширения регистрируются асинхронно после mount).
- **`components/onboarding/`** — `OnboardingWizard` + dismissed-flag в `localStorage` (сбрасывается при смене юзера). Pre-fills `address` + `label = "Main wallet"` если юзер залогинился через SIWS (адрес вытаскивается из synthetic email).
- **`composables/`** — `useWallets`, `useSyncStatus`, `useSolanaWallets`, `useContacts`. **`useWallets` / `useSyncStatus` — module-level singleton'ы**: state шарится между всеми компонентами, каждый имеет `reset()` который AppLayout зовёт при `auth.user.id` change. `useWallets.create/syncOne/resyncOne` автоматом дергают `useSyncStatus().start()` — header pill SYNCING зажигается сразу после POST, не ждёт следующего mount'а. `useSyncStatus` polls `/api/sync/status` каждые 1.5 с пока syncing, авто-стоп; `useSolanaWallets` поддерживает `shallowRef` список detected Solana кошельков.
- **`api/client.ts`** — fetch + JWT (`localStorage['chainbook.token']`).
- **`main.ts`** — глобальный `vite:preloadError` + `router.onError` handler делает `window.location.reload()` (один раз за сессию) если dynamic-import chunk протух после deploy. Без него юзер с открытой SPA во время deploy ловит MIME crash на навигации.
- **`styles/main.css`** — design tokens. `--control-h: 32px` — единая высота form-контролов. Палитра: neutral monochrome — bg `#fafafa`, surface `#f3f3f3`, fg `#000`, accent графит `#525252`. Шрифты: Inter (body **и** h1) + JetBrains Mono для `.mono`. Никакого `font-style: italic`. Native `<select>` стилизован глобально через `appearance: none` + кастомный chevron SVG (тот же path что в custom triggers) — нативные select'ы визуально совпадают с AssetSelect/WalletMultiSelect/ContactSelect. `::placeholder` — `color-mix(fg 40%, bg)` чтобы не читался как заполненное значение.

## First-time UX wiring (легко сломать — поведение неочевидное)

- **TransfersView auto-выбирает первый wallet** на mount **и** на `wallets.length` 0→N transition (через `ensureWalletSelected` + `watch(wallets.length)`). После onboarding wizard'а TransfersView уже mount'ed за overlay'ем — без watch'а autoselect не сработал бы.
- **Если синк ещё в работе и `store.total === 0`** — рендерится inline progress card «Pulling your first batch of transfers…» вместо пустого `TransferTable`. Card сам обновляется когда `useSyncStatus().anySyncing` flip'ает в `false` (watcher в TransfersView дёргает `store.fetchPage()`).
- **WalletsTab.Rebuild from chain** — custom modal с required acknowledgement checkbox, не native `confirm()`. Очень irreversible (wipe notes/categories), native confirm click'ается на автопилоте.
- **AppHeader sync pill**: SYNCED state не рендерится вообще — только SYNCING (с pulsing dot) и SYNC ERROR. Error pill — `<RouterLink to="/configuration">`, tooltip — `${walletLabel}: ${errorMessage}`.
- **DashboardView default tab = `portfolio`** для новых юзеров. Existing keep persistence (localStorage `chainbook.dashboard.tab`).
- **SnapshotView Export CSV** — caveats как `# comment` rows в файле, чтобы disclosure travel'ил с артефактом для accountant'а. Caveats — warning-tinted `<details>` accordion **над** таблицей (Best-effort фраза upfront в subtitle).
