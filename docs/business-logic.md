# Бизнес-логика

Всё, что не выводится из «чтения кода за один присест». Если меняешь правило — обновляй этот файл вместе с кодом.

## Классификация транзакций

Helius возвращает `EnhancedTransaction.type` и `source` (`JUPITER`, `RAYDIUM`, `SYSTEM_PROGRAM` и др.). `normalizeTransaction` в `backend/src/adapters/normalize.ts` превращает `EnhancedTransaction` в массив `WalletTransfer`, где `direction` = `'in' | 'out'` относительно отслеживаемого кошелька.

Поддерживаемые типы (с особенностями):

| Тип | Источник | Поведение |
|-----|---------|-----------|
| `TRANSFER`, `SOL_TRANSFER`, `SPL_TRANSFER`, `TRANSFER_CHECKED` | top-level `nativeTransfers` / `tokenTransfers` | По одной строке на leg, прямая сторона. |
| `SWAP` | events.swap или комбинация native+token | См. ниже «SWAP-коллапс». |
| `INITIALIZE_ACCOUNT`, `CREATE_ACCOUNT` | accountData (top-level пуст) | Synthesize hidden leg из `accountData[].tokenBalanceChanges`. Помечается как rent-overhead если ≤ 0.005 SOL. |
| `STAKE`, `UNSTAKE_SOL`, `WITHDRAW_FROM_STAKE`, `DEACTIVATE_STAKE` | native | Rent (~0.00228 SOL) на stake-account помечается флагом `isRentOverhead`. |
| `BURN`, `BURN_NFT` | top-level | OUT-leg к null-counterparty. |
| `FEE` | синтетическая | Эмитится **только** если `rows.length === 0` после нормализации (failed/sponsored tx) — иначе fee включён в `nativeBalanceChange` нормальных рядов. |
| `unknown` | fallback | Всё, что Helius не распознал. См. задачу #9 — частая причина: tx через wormhole/cross-chain bridges (например MetaMask). |

Источник правды по типу — `tx.type`. `tx.source` параллельно сохраняется в `transfers.tx_source` для красивых ярлыков (см. ниже «Резолв контрагентов»).

## Net-коллапс мульти-leg транзакций (frontend, `TransferTable.vue`)

В чистом виде один Jupiter / Raydium swap может породить 6+ строк (роутинг через несколько пулов, intermediate accounts). Аналогично — Kamino flash-loan: borrow одного актива → внутренние свопы → repay того же актива; нога borrow + нога repay одного mint'а суммируются в 0, реальный экономический эффект — то, что осталось после нетинга. Жёсткое правило отображения:

```
collapsible-группа → 1–2 строки в UI:
  • один OUT — нетто-актив, что пользователь отдал (если netRaw < 0)
  • один IN  — нетто-актив, что пользователь получил (если netRaw > 0)
  Mint'ы с netRaw == 0 выпадают из summary (типичный flash-loan кейс).
```

`COLLAPSIBLE_TYPES = { 'SWAP', 'FLASH_REPAY_RESERVE_LIQUIDITY', 'FLASH_BORROW_RESERVE_LIQUIDITY' }`. Бейдж в свёрнутой строке: `SWAP IN/OUT` для SWAP, `NET IN/OUT` для flash-loan'ов. Когда group expanded, в колонке Type снова виден настоящий `tx.type`.

USD-эквиваленты обеих ног уравниваются на максимум `max(|totalOut$|, |totalIn$|)` — потому что сам swap определяет курс, а отдельные DefiLlama-цены могут расходиться на пару процентов.

**SOL ≡ wSOL.** Solana wSOL (`So11…112`) — это просто wrapped SOL. Поэтому при коллапсе:
- ноги одного направления (например, два OUT — один SOL и один wSOL): берём `max(|a|, |b|)`. Это типичный «transit double-count», когда wSOL временно прокидывается на ATA и сразу разворачивается; одно и то же значение появляется на обоих балансах.
- ноги разного направления: суммируем (это wrap или unwrap — реальное физическое движение).

Кнопка «expand» рядом с группой раскрывает все исходные ноги, как они пришли от Helius — для аудита.

Внутри одной collapsible-группы только первая нога рендерит дату/время и метку кошелька, остальные пустые — `position: 'first' | 'middle' | 'last' | 'only'` управляет этим в `TransferRow.vue`. Border-bottom внутренних ног прозрачный, чтобы группа читалась как один блок.

## Anti-spoofing (`backend/src/services/spam-detector.ts`)

Атаки address-poisoning: злоумышленник присылает транзакцию с адреса, **визуально похожего** на твой контакт, чтобы при следующем исходящем переводе ты скопировал не тот.

### Trusted set

`loadTrustedAddresses(userId)` собирает «известные хорошие» адреса:
- мои кошельки;
- мои контакты;
- адреса исходящих trasfer'ов (раз я туда уже отправлял — это «мой» адрес);
- адреса входящих transfer'ов с USD-значением ≥ $1 (значимые контрагенты).

### Срабатывания

Для каждого `transfers.fromAddress` в `IN`-транзакции:

1. **Exact lookalike**: prefix(4) и suffix(4) совпадают с trusted-адресом → spam, reason `lookalike of <addr>`.
2. **Single-side**: совпал только prefix или suffix (точно) → spam, reason `prefix/suffix match of <addr>`.
3. **Fuzzy**: Hamming-distance prefix(4)+suffix(4) ≤ 1 → spam.
4. **Combined-score**: 9-char fingerprint из (prefix+suffix+pos5+pos6+…) — если ≥ 5 символов совпадают → spam. Это ловит хитрые лукалайки типа `Gwn1ge…9n7B` мимикрирующие `Gwnxr…Vr7B`.

### Dust spray

`IN` SOL ≤ 100 lamports от sender'a, которого нет в trusted-set → spam, reason `dust spray`. Это второй вектор — массовые нано-перечисления для попадания в твою историю.

### Recompute

После каждого `runSync` делается `recomputeSpamForUser(userId)`: в trusted-set могли войти новые адреса (например, после первого исходящего перевода), и старые ряды могут поменять статус.

## System rent (rent-overhead)

Solana требует rent-exempt минимум для каждого аккаунта. Stake-account = 0.00228288 SOL, ATA = 0.00203928 SOL, sync_native = переменная мелочь. Эти движения не несут экономической ценности — это протокольная механика.

`isStakeRentOverhead` в `backend/src/services/sync.ts` помечает транзакции, у которых:
- `type ∈ {STAKE, UNSTAKE_SOL, INITIALIZE_ACCOUNT, CLOSE_ACCOUNT, SYNC_NATIVE, …}`
- amount ≤ 0.005 SOL.

UI показывает их с пилюлей `sys` и скрывает по дефолту через локальный toggle на странице Transfers (раньше было в правилах — перенесено в местный switch как менее «системный» параметр).

## USD pricing (`backend/src/adapters/prices.ts`)

Использует **DefiLlama historical prices** (`/coins/prices/historical/...`). Принципы:
- цены тянутся **на момент `blockTime`** транзакции, не «текущие» — иначе бы любая старая запись «плыла» при переоценке.
- запросы батчатся по mint × округлённому блок-тайму (5-минутный bucket).
- результат — `numeric` колонка `transfers.price_usd`, выставляется при INSERT.
- если цены нет (новый токен, NFT) → `null`, UI показывает `—`.

Формат отображения — `frontend/src/lib/format.ts` через `Intl.NumberFormat('en-US')` с адаптивной точностью (4 знака под $1, 2 под $100, ноль выше). Запятая — разделитель тысяч.

## Резолв контрагентов

Один и тот же `transfer.toAddress` (или `fromAddress` для `IN`) разрешается в человекочитаемый ярлык по приоритету:

```
1. contacts            — пользовательская адресная книга (то, что ты сам пометил)
2. known_addresses     — сидированная таблица 30+ известных протоколов
                         (Jupiter, Raydium, Orca, Meteora, pump.fun, Marinade,
                          Drift, Solend, Tensor, Magic Eden, …)
3. tx.source mapping   — `lib/tx-source-labels.ts`: JUPITER → "Jupiter",
                         RAYDIUM → "Raydium" и т. д. Системные (SYSTEM_PROGRAM,
                         SOLANA_PROGRAM_LIBRARY) → null, чтобы не зашумлять.
4. fallback            — короткий хэш `Bnsr…kFT`.
```

Frontend отдаёт `transfer.counterpartyLabel` (если есть). Цепочку резолва вычисляет `backend/src/routes/transfers.ts` при выдаче.

`known_addresses` сидируется идемпотентно при старте сервера (`services/known-addresses.ts:seedKnownAddresses`).

## Wallet labels & colours

В `wallets` колонки `label TEXT NOT NULL` и `color TEXT NOT NULL DEFAULT 'slate'`. 20 предопределённых цветов в `lib/wallet-colors.ts` (один и тот же массив на frontend и backend). UI:
- в таблице рядом с временем рендерится rounded-square 10×10 (`color-mix(in srgb, swatch 55%, bg)` — приглушённый), с аббревиатурой лейбла рядом;
- hover показывает popover с полным лейблом и адресом;
- фильтр по кошельку использует тот же цвет как индикатор.

`abbreviateLabel(label)` в `lib/wallet-colors.ts` отдаёт 2–3 заглавных буквы из названия («Wing It» → «WI», «Cold Storage» → «CS»).

### Label encryption (opt-in, client-side E2EE)

Пользователь может включить шифрование **лейблов** кошельков и контактов (`wallets.label`, `contacts.label`) — opt-in toggle на Backup-табе, reversible on/off. Threat model — **только серверная сторона**: оператор / владелец БД / dump / backup-файл не должны читать лейблы; клиентское устройство out of scope (поэтому ключ дешифрования держится в `localStorage` до logout'а).

- **Envelope-шифрование.** Случайный per-user DEK (AES-256-GCM) шифрует каждый лейбл; DEK оборачивается дважды — под passphrase и под recovery-code, оба через Argon2id — и **никогда не уходит на сервер**. Сервер хранит только wrapped DEKs + KDF-материал (`user_label_encryption`, migration 0026).
- **`enc:v1:` envelope в той же `label`-колонке** + флаг `users.labels_encrypted`: когда флаг взведён, сервер трактует лейблы как opaque-ciphertext (никакого ilike/sort по лейблу на бэкенде). Frontend рендерит через `displayLabel`/`primeLabels`; locked-лейбл показывается как `🔒 <address>`, поиск/сортировка по лейблу уходят client-side.
- **Что НЕ шифруется:** адреса (публичны on-chain — нужны для contact↔transfer matching), суммы, даты, категории, заметки. Публичные имена контрагентов от Helius (`services/identity.ts`) — отдельный concern, остаются plaintext (kind-gating).
- Потеря и passphrase, и recovery-code → лейблы невосстановимы (honest E2EE — сервер никогда не держал DEK). Backup (v3) несёт wrapped-ключи, restore остаётся lossless и дешифруемым. Спека: `docs/specs/2026-06-16-label-encryption-design.md`.

## Rules (display)

Сейчас работают:
- `hide_below_amount` — скрыть < `threshold_usd` (default $0.01, **disabled by default**).
- `hide_nft` — скрыть всё, что распознано как NFT-операция (default: enabled).
- `hide_type` — скрыть конкретный type (config: `{ type: 'BURN' }` etc).
- `group_transfers` — визуальная группировка нескольких ног одной tx (default: enabled).
- `group_nft` — то же для NFT-операций (default: enabled).

Хранятся в `rules`, по одной строке на пару `(user_id, rule_type)`. `rules.config` jsonb. По дефолту все включены кроме `hide_below_amount`, который должен быть явно opt-in (иначе пользователь не увидит мелкие, но валидные переводы).

Локальные toggles на странице Transfers (живут в `useTransfersStore.filters`, persist в localStorage v2 — `chainbook.transfers.filters.v2`):
- **Anti-spoofing** — скрыть `isSpam=true` ряды (default ON).
- **Hide blocked** — скрыть `isBlocked=true` ряды (default ON).
- **Hide fees** — скрыть `type='FEE'` ряды (default ON).
- **Hide system dust** — скрыть `isRentOverhead=true` ряды (default ON).

Тогглеры лежат на одной строке с Date / Amount / Reset (см. `TransferFilters.vue` row 2).

## Категории (per-row)

Каждый transfer может иметь множество назначенных категорий через `category_assignments(transfer_id, category_id)`. UX-правила:

- **Только листья назначаемы.** Родительские узлы — организационные. `useCategoriesStore` рекурсивно walk'ит дерево и отдаёт `leaves` (id, name, dotted path, treeId, treeName).
- **One category per transfer (визуально).** `CategoryAssign` — single-select chip в строке. Текущая категория = первый лист в `transfer.categories`. PUT шлёт `categoryIds: [id]` — заменяет всё назначение целиком.
- **Auto-assign по counterparty.** В `services/sync.ts:autoAssignCategoryFromHistory` после insertTransfer ищется самый последний предыдущий transfer того же `userId` с тем же counterparty, у которого есть category-assignment, и копируются те же категории на новый ряд (`ON CONFLICT DO NOTHING`). Spam / rent-overhead скипаются.
- **Tree popover.** При открытии `CategoryAssign` рендерит весь tree всех `category_trees` с отступами по depth. Парент-ноды некликабельны, листья — кнопки. Есть **Remove category** action.
- **Visual:** chip с фоном `#eeece2`, бордером `#d8d5c4`, text `var(--color-fg-muted)`. Empty state: `Not assigned.` с dashed-бордером. На hover — `var(--color-fg)` + темнее border.

## Категории (filter)

Параллельно фильтр в `TransferFilters` через компонент `CategoryFilter` (multi-select tree picker):

- Backend `/api/transfers?categoryIds=a,b,c` — sub-select против `category_assignments`. Реализация через `inArray(transfers.id, db.select(...).from(categoryAssignments).where(inArray(...)))` — drizzle параметризует uuid-массив корректно.
- **Sentinel `__none__`.** Опция «Not assigned» в popover'e — в CSV прилетает строка `__none__`, backend разбивает на `realIds` + `wantsUnassigned` и собирает OR из двух веток: `id IN (assigned)` и `id NOT IN (any-assignment-at-all)`.

## Block-list (manual)

Параллельно эвристическому anti-spoofing — пользователь может **жёстко заблокировать** конкретный адрес контрагента:

- Хранилище — `contacts.is_blocked = true`. Заблокированный адрес автоматически попадает в Address Book.
- На каждый `transfers` ряд после блокировки пересчитывается `is_blocked` (`services/blocklist.ts:recomputeBlockedForUser`). Тот же пересчёт делается в конце `runSync`.
- API: `POST /api/blocklist { address }`, `DELETE /api/blocklist/:address`, `GET /api/blocklist`. Дополнительно `PUT /api/contacts/:id` принимает `isBlocked`.
- UI: row action menu имеет «Block this counterparty» / «Unblock»; на странице Transfers тогглер «Hide blocked» (default ON). Заблокированные ряды получают пилюлю `blocked` в counterparty cell.
- Свои кошельки заблокировать нельзя — backend бросает 400.

## Notes (per-row free-form)

Каждый transfer может нести произвольную текстовую заметку (`transfers.note text`, max 500 chars):

- Создаётся через 3-dot context-menu → **Add note** / **Edit note** → модалка `TransferNoteDialog` с `<textarea>` (500-char counter).
- Сохраняется через `PUT /api/transfers/:id { note }` (либо `null` для очистки).
- Поиск по ноте — `search` параметр в `/api/transfers` тоже ilike-матчит `note`.
- Рендеринг: после parent-row рендерится sub-row `<tr class="note-row"><td colspan="8">…</td></tr>`. Parent получает класс `has-note` → его `border-bottom` гасится → они визуально склеиваются. Sub-row начинается под Category-колонкой (один пустой `<td class="note-spacer">` под Wallet, потом `<td colspan="8">` с текстом). Шрифт — JetBrains Mono `font-weight: 300`. Render-site: `TransferTable.vue`, не `TransferRow.vue`, потому что fragment-second-root внутри `<table>` некорректно мерджит colspan в некоторых браузерных табличных раскладках.

## Notifications

In-app feed уведомлений о свежих транзакциях (таблица `notifications`, `kind` — свободный):

- Создаются в `services/sync.ts:maybeNotifyTransfer` после каждого insertTransfer для не-spam / не-rent-overhead / не-FEE рядов. Failed tx (`tx.transactionError`) → `kind: 'tx_failed'`; обычные in/out → `transfer_in` / `transfer_out` с amount + symbol + abbreviated counterparty в body.
- API: `GET /api/notifications`, `PUT /api/notifications/:id/read`, `PUT /api/notifications/read-all`, `DELETE /api/notifications/:id`.
- UI: `NotificationsBell` в `AppHeader`. Polling каждые 30 секунд; при росте unread-count поднимается system-level Notification API push (если `Notification.permission === 'granted'`).
- Background mobile push (Web Push + service worker + VAPID) — заложен задел в `TODO.md`, не реализован.

## Tx-classification: UNKNOWN → BRIDGE / TRANSFER

Helius возвращает `tx.type = 'UNKNOWN'` когда parser не распознал паттерн (часто bridges + memo-flows). `lib/unknown-tx-classifier.ts` промотирует:

- `BRIDGE` — если `tx.source` ∈ {WORMHOLE, ALLBRIDGE, PORTAL, MAYAN, MAYAN_FINANCE, DEBRIDGE, …} ИЛИ программа в инструкциях совпадает с известным bridge-program-id.
- `TRANSFER` — если есть movement, `tx.source` системный, и все программы — system-ish (SystemProgram, Token, ATA, Memo, ComputeBudget).
- иначе `UNKNOWN` остаётся.

Бэкфилл: `POST /api/sync/reclassify-unknown` пробегает по существующим UNKNOWN-рядам и реклассифицирует те, у кого `raw_data` всё ещё в БД.

## SWAP / flash labels

Бейдж типа на SWAP-ноге показывает **`SWAP IN`** или **`SWAP OUT`** — direction-зависимая подпись. Распространяется и на свёрнутый two-row summary, и на expanded leg view. Для свёрнутых flash-loan групп (`FLASH_REPAY_RESERVE_LIQUIDITY`, `FLASH_BORROW_RESERVE_LIQUIDITY`) бейдж — **`NET IN`** / **`NET OUT`**, чтобы подчеркнуть что это нетто-результат всех ног.

## Filter persistence

`useTransfersStore.filters` persist в `localStorage['chainbook.transfers.filters.v2']` на каждое изменение. Reset filters очищает state и storage. Версионированный ключ позволяет добавлять новые поля без поломки saved state.

## USD pricing format

Все долларовые значения проходят через `lib/format.ts:formatUsd(value)` → `Intl.NumberFormat('en-US')` с адаптивной точностью (4 знака под $1, 2 под $100, 0 выше). Запятая — разделитель тысяч (`$1,234.56`).

## Backup / restore (full snapshot)

`Configuration → Backup` даёт пользователю выгрузить состояние одного аккаунта в один файл и восстановиться из него. Реализация — `backend/src/services/backup.ts` + `backend/src/routes/backup.ts` + `frontend/src/components/config/BackupTab.vue`.

**Формат файла.** Один gzip'нутый JSON, имя `chainbook-backup-<YYYY-MM-DD>.json.gz`, MIME `application/gzip`. Шапка: `{ format: 'chainbook-backup', version: 1, exportedAt, user: { email, name } }` + массивы `wallets`, `contacts`, `rules`, `categoryTrees`, `categories`, `transfers`, `categoryAssignments`. Numeric/timestamp поля сериализуются строками для precision-safe round-trip.

**Что входит:** wallets (включая label/color/lastSyncedAt), contacts (включая `is_blocked`/`is_me`/note), rules, category-trees + categories (полная иерархия с `parentId`), transfers (всё включая `is_spam`/`spam_reason`/`is_blocked`/`is_rent_overhead`/`note`/`raw_data`/`tx_source`), category-assignments. **Что НЕ входит:** identity (`users`/`auth_identities` — файл крепится к залогиненному пользователю на восстановлении), эфемерное (`notifications`, `sync_status`), глобальное (`known_addresses`, `token_metadata`).

**Семантика import — Replace.** `POST /api/backup/import` (Content-Type `application/gzip`, raw body, лимит 100 MB) распаковывает, валидирует через zod, и в одной DB-транзакции стирает данные текущего пользователя (`wallets/contacts/rules/category_trees` + всё, что каскадится — `transfers`, `categories`, `category_assignments`) и вставляет содержимое файла. Identity не трогается.

**ID-стратегия.** Оригинальные UUIDs из файла НЕ сохраняются. На import регенерируются новые `randomUUID()` для wallets / category-trees / categories / transfers; старый-→-новый маппинг используется для перевода всех FK (`transfers.walletId`, `categories.parentId`/`treeId`, `categoryAssignments.transferId`/`categoryId`). Защищает от cross-account-импорта и от двойного импорта одного файла. Categories вставляются в топологическом порядке (parents → children) так как `parent_id` FK не deferred.

**Версионирование.** `version: 1`. На import файл с `version > BACKUP_VERSION` отбрасывается с 400 — чтобы апгрейдить deploy перед откатом данных, не поломав схему. Будущие поля можно дописывать в v1-схему, помечая optional, или поднимать `BACKUP_VERSION` при breaking-changes.

**UX.** Кнопка `Download backup` тянет gzip и сохраняет через `<a download>`. Кнопка `Restore from backup…` открывает file picker (`accept=".gz,.json,application/gzip"`); после выбора — `window.confirm()` с явным текстом "это сотрёт текущие данные", затем POST gzip'а, и `window.location.reload()` чтобы все Pinia-сторы перетянулись. Тест round-trip — `backend/tests/backup.test.ts`.

## Dashboard aggregation

Dashboard реконструирует и текущий снимок holdings, и историческую time-series **прямо из таблицы `transfers`** — отдельного materialized-store нет. Маска фильтрации совпадает с дефолтной маской ленты Transfers: `is_spam = false AND is_blocked = false AND is_rent_overhead = false AND visible = true`.

- **Текущие holdings:** на mint считается `SUM(amount × sign(direction))`, фильтр `HAVING balance > 0`. `wallet_ids` — `array_agg(DISTINCT)`. USD-стоимость = `balance × current_price` из `adapters/prices.fetchCurrent` (DefiLlama, in-memory TTL=5 мин). Mints без свежей цены попадают в `priceErrors` и не входят в `totalUsd`.
- **Time series (holdings):** flows бакетируются по `date_trunc(granularity, block_time)`, last-observed `price_usd` за бакет берётся через `array_agg ORDER BY ... DESC FILTER (WHERE NOT NULL)`. Отдельный `opening`-запрос считает баланс на момент `range_start`, чтобы короткие диапазоны показывали абсолютные значения. Cumulative собирается в JS.
- **Time series (netflow):** `SUM(amount × sign × price_usd)` по бакету. Opening **не** применяется. USD = null, если ни одна tx в бакете не несёт `price_usd`.
- **Гранулярность:** `30D`/`3M` → day, `9M`/`1Y` → week, `ALL` → month.
- **Отрицательные реконструированные балансы** отрезаются `HAVING > 0` в /holdings и оставляются как есть в /timeseries (полезный сигнал об ошибочно не-помеченном rent-overhead leg или пропущенном дропе токена).

## Capital-gains export (realized-gains report)

`Reports → Capital Gains` runs a full realized-gains computation from ledger `transfers` and downloads a jurisdiction-specific CSV. Design spec: `docs/specs/2026-06-02-form8949-export-design.md`.

**`internal` flag.** `wallets.internal` and `contacts.internal` (migration 0019) mark addresses owned by the reporting entity. Only `internal` wallets participate in lot pools. A transfer where both counterparties are `internal` is a self-transfer — no disposal, lots migrate instead.

**FIFO cost-basis engine** (`services/tax-export/cost-basis.ts`). Processes the full history of all `internal` wallets oldest-first. Key rules:
- Self-transfers carry the acquired lot's basis into the receiving wallet's pool (no gain/loss).
- Network fee (gas) is charged once per transaction signature against the SOL lot pool, not per leg.
- Spam and hard-blocked transfers are dropped. User-hidden transfers (e.g. rent-overhead) are included — they are real economic movements.
- Lot underflow (disposal exceeds available basis — typically from capped sync history): basis is zeroed to $0, a `zero_basis` caveat is emitted.
- Missing proceeds (no `price_usd`): a `no_proceeds` caveat is emitted; disposal is included at $0 proceeds rather than dropped.
- Untracked-out policy: `migrate` (carry phantom lot) or `dispose` (realize at $0 basis). Untracked-in: `zero` ($0 cost-basis) or `fmv` (use historical price as basis).

**Scope.** `per_wallet` — each wallet has its own FIFO lot pool (required for US 8949). `per_person` — all `internal` wallets share one pool (required for DE §23 and UK Section 104).

**Section 104 cost-basis engine** (`services/tax-export/section104.ts`). HMRC pooling — a different cost-basis model than FIFO (one running averaged pool per asset, not discrete lots), so it is a separate engine alongside the FIFO one; FIFO is untouched. Single pass over chronologically-sorted netted groups, per-person scope (one UK taxpayer = one averaged pool per asset across all internal wallets). Each disposal applies HMRC's three matching rules in strict order: **same-day** (acquisitions on the same UTC day, before or after) → **30-day** bed-and-breakfast (acquisitions in `(disposal, +30d]`, oldest-first) → **Section 104 pool** (running average). One disposal can emit multiple realized lines, each tagged with its `matchRule` (`'same-day' | '30-day' | 'section-104'`); FIFO leaves `matchRule` undefined. Toggles (`untrackedIn`/`untrackedOut`) and self-transfer handling mirror the FIFO engine. The pool-unwind reverses the actual pooled cost — it never emits a negative basis.

**Jurisdiction formatters** (`services/tax-export/jurisdictions/`). Registry `GAINS_FORMATTERS`. `gains.ts` dispatches FIFO vs Section 104 on the formatter's `matcher` (also part of the gains cache key):
- **`us-8949`** — FIFO matcher; per-wallet scope; IRS Form 8949 columns; Short-term (Box I, holding period < 365 days) vs Long-term (Box L, ≥ 365 days); amounts in USD.
- **`de-anlage-so`** — FIFO matcher; per-person scope; §23 EStG: disposals held > 1 year are steuerfrei (excluded with a zero-gain line); German column headings; amounts in USD.
- **`uk-sa108`** — `section104` matcher; per-person scope; per-disposal rows with columns `Asset, Disposal Date, Quantity, Proceeds (USD), Allowable Cost (USD), Gain/Loss (USD), Matching Rule, TxHash`. No long/short term (UK CGT is flat). Amounts in USD with a disclosure to convert to GBP at the HMRC rate (mirrors the DE formatter's EUR approach).
- **`ch-valuation`** — registered but `enabled: false` (matcher `'none'`); route returns 501. Out of scope: it is a year-end wealth valuation (Steuerwert), a separate future pipeline rather than a realized-gains report.

**Route.** `GET /api/reports/gains?jurisdiction=&year=&from=&to=&walletIds=` streams the CSV (`/api/reports/export?format=uk-sa108` now allows `section104` through). `GET /api/reports/jurisdictions` returns the registry manifest (code, label, enabled, scope, disclaimer) used by the frontend dropdown.

**Known limitations (intentional).** All amounts are in USD — EUR/GBP/CHF FX conversion is future work (formatters carry a convert-at-the-official-rate disclosure). UK SA108 does not yet apply the £3,000 annual exempt amount or loss carry-forward. Lot/pool tables are not persisted; every download recomputes from full history. Methods offered are FIFO (US/DE) and HMRC Section 104 pooling (UK); no HIFO/LIFO. DeFi positions (Kamino, Meteora, Jupiter) are not historized — live state only, unrealized DeFi gains are out of scope.

## Tax export (Koinly Universal CSV)

Reports → Download собирает Koinly Universal CSV из ledger `transfers` через движок `services/tax-export/` (format-neutral `extract` → `TaxEvent[]` IR → реестр форматтеров → generic `csv`).

- **Коллапс:** строки группируются по `signature` и неттятся по mint (SOL+wSOL схлопываются в один SOL-leg). 1 out + 1 in → `trade`; только in → `deposit`/`income`; только out → `withdrawal`.
- **Multi-mint split:** когда нетто-движение затрагивает >2 ассетов, крупнейшая по USD пара out↔in идёт в `trade`, а каждый оставшийся нетто-leg — отдельной deposit/withdrawal-строкой с тем же TxHash (lossless).
- **Fee:** только **исходящие** rent/FEE-leg'и считаются уплаченной комиссией и уходят в Fee-колонку. **Входящий** rent-leg (возврат ренты при close-ATA) — это реальный приход, он остаётся в econ-неттинге как deposit.
- **Лейблы (двухстадийно):** `events.ts` маппит `sourceType → tag` (нейтрально), `formats/koinly.ts` маппит `(kind, tag) → Label`. Явный Label ставится только для налогово-значимых случаев (`swap`, `reward`, `airdrop`); остальное пусто — Koinly применяет свой deposit/withdrawal/transfer-матчинг. Спорное (burn, таксируемость стейка) намеренно оставляем blank.
- **Net Worth:** сохранённый исторический `price_usd`, стейблы пинятся к $1, пусто где цены нет (тогда оценивает Koinly — наш override только при уверенности). Суммы рендерятся по `decimals` mint (без float-шума).
- **Исключения:** `is_spam` / `is_blocked` / `visible=false`.
- **Caveats** (unpriced legs, multi-asset split, скрытые строки, неоднозначные символы) отдаются вне тела CSV — счётчиком в заголовке `X-Chainbook-Caveats` и JSON-пробой `?caveats=1`, никогда comment-строками (парсер Koinly строгий). Каждый `no_price` эмитится по `(signature, mint)` и несёт `txHash`/`date`/`mint`/`symbol` + флаг `resolvable` (есть symbol → распознанный токен). UI рендерит caveats таблицей (Type · Date · Asset · Transaction · Detail · Action).
- **Pull price:** для `no_price`-строк с `resolvable=true` кнопка дёргает `POST /api/reports/resolve-price { signature, mint }` → `resolveTransferPrices` (в `services/price-backfill.ts`) тянет DefiLlama historical через `prefetchPrices` и пишет `transfers.price_usd`. Цена появляется во всём леджере (export, dashboard, snapshot), не только в экспорте. Нет цены → `{ resolved: 0 }`, БД не меняется. Стейблы пинятся к $1 (защитно — сюда не доходят, т.к. никогда не `no_price`).
- **Безопасность:** generic `csv.ts` нейтрализует formula-injection (ведущие `= + - @` tab/CR → префикс `'`, числа не трогаются); роут валидирует `from`/`to` как `YYYY-MM-DD` и санитизирует `range` перед `Content-Disposition`.
- **Pluggable:** новый формат (CoinTracker, Form 8949) = файл в `formats/` + строка в реестре; слой выборки не меняется.

## Validator accounts

A validator (vote + identity address) is added through the validators module (entitlement `validators`, kill switch `VALIDATORS_ENABLED`). Vote txs are never collected; the ledger is built from one aggregated row per epoch and kind plus the few real transactions.

| Type | Wallet | Dir | Meaning |
| --- | --- | --- | --- |
| `VALIDATOR_INFLATION` | vote | in | inflation commission, `getInflationReward`, dated at `effectiveSlot` |
| `BLOCK_REWARD` | identity | in | leader fees of the epoch (RPC for the last closed epoch, SVT / Trillium before) |
| `VOTE_FEES` | identity | out | vote tx fees, bounded by `slots x 5000` lamports, excess goes to the residual |
| `VALIDATOR_ADMISSION_TICKET` | vote | out | Alpenglow (epoch 1064+): flat 0.8 SOL per epoch debited from the vote account at the boundary, booked in window k for epoch k+1 (`ADMISSION_TICKET_LAMPORTS`, `ALPENGLOW_EPOCH`); replaces vote tx fees, which fall to ~0 |
| `VALIDATOR_UNRECONCILED` | either | in/out | balance change we could not explain (> 0.01 SOL) |
| `MEV_COMMISSION` | vote | in | **real** Jito claim tx, found via the `ClaimStatus` PDA and verified (see below), retyped; never synthetic |

- **Two wallets, one import (amendment 20):** the user pastes either address; the import hook resolves the pair and creates two `wallets` rows (`validator_vote`, `validator_identity`, shared `validator_id`) with the label and colour typed once. From then on they are two ordinary wallet entries everywhere — Settings → Wallets, the ledger wallet filter, the dashboard wallet picker, ledger pills — told apart by a `vote` / `ident` role chip (`lib/wallet-roles.ts`); each keeps its own label and colour. The ledger filter and the dashboard picker also carry a virtual `vote + ident` entry ahead of each pair (`validator:<id>`, the `validatorId` query param; in the picker it toggles both wallets and stands in for a fully selected pair). What stays joint lives on the backend: syncing either wallet runs the whole epoch bundle, and deleting either deletes the validator with both wallets (the Settings confirm says so).
- **Synthetic rows:** `signature = epoch:<N>:<TYPE>:<walletAddress>`, `source = validator_epoch`, SOL, empty counterparty, `slot` always set. Block-time is the first block of epoch N+1 (inflation: `effectiveSlot`). Re-running an epoch diff-upserts by `(wallet, signature)`, so notes and categories survive.
- **MEV is booked only on the real claim.** No claim found means no lamports arrived; the stats source's MEV figure (SVT `jitoReward` / Trillium `mev_to_validator`) is kept for display in `validator_epochs` only. Epoch k also re-checks the claims of k-1…k-3 (`MEV_CLAIM_LOOKBACK_EPOCHS`): the claim of k-1 lands in window k, and late cranks land further out (a 3.4 SOL claim of epoch 598 was cranked in 600).
- **Reconciliation:** identity window `[start(k), start(k+1))`, vote window `(eff(k-1), eff(k)]` (inflation `effectiveSlot`); `residual = ΔB - Σ net(rows with slot in window)`. A residual within 0.01 SOL folds into `VOTE_FEES`; when the fee comes from a stats source (SVT/Trillium) the window widens to ±5% of that fee, because the source is an estimate and residuals of that size are its noise, not transfers (on the reference validator 165 such epochs net to +2.5 SOL over 412 SOL of fees). The RPC epoch keeps the absolute floor only. Anything beyond becomes `VALIDATOR_UNRECONCILED` (warning tint; hidden by the ledger's System toggle by default — `LEDGER_ONLY_HIDDEN_TYPES` — but kept in dashboard aggregates, since it is a real balance movement) — but on a stats-sourced epoch the **probe search** runs first (`modules/validators/probe-search.ts`, amendment 18): a binary search over the identity balance using `getTransactionsForAddress` anchors (10 credits each), where a window is clean when its delta minus the rows the ledger already holds stays inside `[-5000 x slots, +block rewards of the epoch]`; jumps are split at a midpoint anchor until a leaf of <= 256 slots, and only leaves are scanned (one GTFA page) and ingested into both bundle wallets, capped at 2 000 credits per epoch and sync (~200-600 credits per epoch in practice vs 43 200 for a full scan). What it cannot see — transfers smaller than the epoch's block rewards (~1-2 SOL on the reference validator) and opposite-sign transfers inside one window — stays unreconciled. The corridor's upper bound is the stats source's block-reward figure: if SVT/Trillium understate it, the search descends into reward-only windows and spends probes on empty leaves (bounded by the 2 000-credit cap); it never ingests a wrong row. **Find transactions** runs a full scan of one epoch (explicit credit estimate, confirmation, one scan per user at a time) and replaces the row with the found transfers. Every module RPC call and Enhanced batch is gated by the daily Helius budget (`assertHeliusBudget` per request, not once per job), and one scan window stops with an error past `SCAN_MAX_PAGES` (540 pages of 1000 txs, i.e. a full epoch of identity votes plus slack).
- **Both sides of a vote↔identity transfer:** every tx found by a scan (identity jump scan, Find transactions) or by cross-reference (another of the user's wallets moved SOL to/from the vote or identity address) is ingested into both bundle wallets; the normalizer emits nothing for the uninvolved one. Otherwise a vote→identity withdrawal is half a self-transfer: the vote side shows an unexplained outflow and the tax export a withdrawal.
- **MEV claim verification:** `getSignaturesForAddress(ClaimStatus PDA)` lists every tx that merely mentions the PDA, and anyone can send SOL to a vote account in such a tx. A tx counts as the claim only if it succeeded and carries a tip-distribution-program instruction (top-level or inner — on mainnet the claim is a CPI from a Router crank) with the Anchor `claim` discriminator whose account list has the PDA immediately followed by the vote account (`jito.tipClaimAmount`). The booked amount is the `amount` field of that instruction, not the vote account's balance change: the ingested tx is reduced to one SOL leg TDA → vote for exactly that amount (no token legs, no events), so anything the cranker bundles into the same tx stays an unexplained residual. Golden fixture: `tests/fixtures/jito-claim-epoch-1054.json`.
- **Withdraw-authority discovery:** every sync reads the vote account's current `authorizedWithdrawer`, lists its signature history (cap 5000) and ingests the txs holding a Vote `Withdraw` of this vote account into both bundle wallets; the rest go to `wallet_dropped_sigs` so later syncs skip them. Withdrawals are signed by the authority, so this finds them all for a few hundred credits instead of ~43k credits per epoch scan. Skipped when the identity is the withdrawer (its history is the vote stream) or the history exceeds the cap; an earlier authority (before an `Authorize` change) is not followed, and Find transactions covers what remains.
- **Vote `Withdraw` is not a vote.** The scan drops plain votes before ingest by instruction discriminant (Vote, UpdateVoteState, CompactUpdateVoteState, TowerSync and their Switch variants), never by "single Vote-program instruction" alone, which also matches `Withdraw` (3). Helius returns a Withdraw as `UNKNOWN` with no `nativeTransfers`; normalize names the counterparty from the instruction accounts `[vote, recipient, authority]` on both sides and both sides are re-tagged `VOTE_WITHDRAW` (outflow side only on a decoded Withdraw: funding a new vote account also nets negative). Migration 0030 backfilled the counterparty of older rows, because the dedup key includes from/to.
- **Token (ATA) discovery (2026-10-31):** the balance walk sees only SOL, so an SPL credit to the identity — a JitoSOL claim from the `Boostx…` program paid 0.22 JitoSOL against a rent-plus-fee footprint of 0.0009 SOL — sits inside every tolerance and was never scanned for. Each sync now also walks the token-account histories of both bundle wallets with core sync's ATA path (`adapters/ata-transfers.ts`, per-ATA cursors in `ata_sync_cursors`, `validator-sync.ts:ataDiscovery`), fetches the unseen signatures and ingests them into both wallets; the SOL leg lands too, so the epoch reopens and its residual shrinks. A cursor advances only after its signatures are booked (the SYNC-001 rule). Cost: one `getTokenAccountsByOwner` per wallet plus one signature page per ATA.
- **Late rows reopen settled epochs:** a newly inserted real row whose slot falls in a `done`/`partial` epoch (vote: vote window; identity: `floor(slot / 432000)`) sets that epoch back to `retry`. Cross-reference runs before the epoch list is built, and epochs reopened mid-run are picked up in the same sync (each epoch at most once per run), so a stale `VALIDATOR_UNRECONCILED` row is diff-upserted away instead of double-counting the real row.
- **Crash safety:** an epoch's writes are not one DB transaction; it is crash-safe because every write is idempotent (dedup-key inserts, diff-upserted synthetic rows), the epoch status is written last, and the per-validator lock serializes sync and Find transactions. A sync that fails before its own bookkeeping flags both bundle wallets as `error`.
- **Closing anchor may lag (Alpenglow).** The last closed epoch needs the identity's first tx of the next epoch as its closing balance anchor. Pre-Alpenglow that was the first vote tx, one slot in; now the identity sends no vote txs and the anchor can lag the boundary by hours. `identityEpoch` raises `AnchorPendingError`, the epoch is saved as `retry` and the bundle stays `synced` — it settles on the next sync (module timer ~6 h). Only real failures mark the wallets `error`.
- **Alpenglow / admission ticket (amendment 19):** from epoch 1064 validators cast no vote transactions, so SVT vote cost drops to ~0 and the identity fold has nothing to absorb; instead the vote account pays a flat Validator Admission Ticket (0.8 SOL per epoch — not a tax, whatever the “VAT” nickname suggests) at each epoch boundary. The ticket is a constant, not read from chain: window k (which ends at `eff(k)`, just after the k→k+1 boundary) books `VALIDATOR_ADMISSION_TICKET` for epoch k+1 when `k + 1 >= 1064`, and the vote residual is computed net of it. Two identity-side consequences: a missing stats vote cost on an epoch ≥ 1064 means **zero** (before Alpenglow a gap repeats the previous epoch's fee — repeating it here produced a fake `VOTE_FEES` with a matching positive residual), and because zero fees cannot absorb a positive residual, a tolerance-size positive residual folds into `BLOCK_REWARD` instead (`settleVoteCost.blockRewardFold`): leader rewards are the identity's only tx-less income, and the stats figure misses crumbs. A governance change of the amount means updating `ADMISSION_TICKET_LAMPORTS`; a validator that was not charged (delinquent) shows the ticket plus a matching positive residual, so the discrepancy stays visible. Reference validator: windows 1063–1066 went from `VALIDATOR_UNRECONCILED` −0.8 SOL each to reconciled.
- **`transfers.epoch` — accounting epoch.** Set by the module only: synthetic rows carry their epoch (migration 0032 backfills it from the signature), a Jito MEV claim carries the **tip-distribution epoch it pays for** (`ingestMevClaim` stamps it; `backfillMevEpochs` recovers it for older rows by matching `from_address` against the TDA PDA of the last few epochs). Every other row is NULL and the transfers API falls back to the slot's epoch (`epoch` + raw `txSource` are on the DTO).
- **Sync progress line (Settings → Wallets, 2026-11-01).** `GET /api/validators/:id/progress` counts the bundle's terminal (`done`/`partial`) epochs against the range the sync walks, `[firstEpoch, lastClosed]` (`lastClosed` = current RPC epoch − 1, cached 60 s in the route), plus `partial`/`pending` (`retry`/`error`) counts. `modules/validators/useValidatorProgress.ts` fetches it once on mount and every 3 s while either wallet of the pair is `syncing` (per `useSyncStatus`), once more when the sync ends: «syncing · epoch 873 / 1071 · 73 %» while running (percentage capped at 100), «epochs 334–873, 2 partial, 1 pending» idle. The running step comes from `phase` (`modules/validators/phase.ts`, process-local, set by `syncBundle`, cleared in `finally`): `mev-backfill`, `first-epoch`, `cross-reference`, `withdrawals`, `token-accounts` name themselves («syncing · token accounts · 73 %»), `epoch:<n>` names the epoch being processed; null while queued («syncing · queued»).
- **Per-epoch collapse in the ledger (UI only, `lib/transfer-groups.ts`).** Two pooled groups, like the SWAP collapse but keyed across the whole page rather than by adjacent signature; rows, API semantics and the tax export are unchanged. *MEV:* the vote's `MEV_COMMISSION` claim and the identity's `INIT_TIP_DISTRIBUTION_ACCOUNT` rent (0.0015 SOL, paid during the epoch, refunded to the vote account when the TDA is closed — the steady sub-tolerance vote credit) of one validator and epoch show as one "MEV" row with an `Epoch N` chip instead of the TDA address; a lone claim shows the chip too. *Jito housekeeping:* since Alpenglow the tip-payment program flushes leftover tips to the identity several times per epoch (`CHANGE_TIP_RECEIVER` crumbs of 0.0001–0.0004 SOL) and the identity sends fee-only `change_tip_receiver` / `change_block_builder` txs — ~20 rows per epoch — pooled by `(wallet, epoch)` into one "JITO OPS" row dated at the newest tx. All three Jito housekeeping types (`JITO_HOUSEKEEPING_TYPES` in `lib/system-tx-types.ts`) are hidden by the ledger's **System** toggle by default, together with the lookup-table plumbing, and excluded from the dashboard's visible mask; unlike the lookup-table types they are not fee-typed for tax (the tip flushes are income crumbs).
- **Tax:** inflation, block reward and MEV are income (`staking_reward`). `VOTE_FEES` and `VALIDATOR_ADMISSION_TICKET` are SOL spent as an operating expense: tagged `fee` (Koinly label `cost`) but an economic out-leg, i.e. a **disposal at FMV** — FIFO and Section 104 relieve the SOL lots and realise `FMV − basis`, and the USD value is the expense line for the accountant. (Core gas stays glued to the leg it paid for; treating vote fees the same way left ~2 SOL per epoch in the identity inventory that no longer existed.) `VALIDATOR_UNRECONCILED` is excluded from every tax path (export, FIFO and section 104 gains) with a `validator_unreconciled` caveat.
- **Epoch stats sources:** closed epochs before the last one take block rewards and vote cost from SVT validators history (`votingReward`, `votingFee`; from epoch 334 — SVT has all-zero rows for 323–333, and a zero `votingFee` is read as unknown; an unknown vote cost repeats the previous epoch's fee, which barely moves between epochs), falling back to Trillium (from 552; its `vote_cost` is null for every validator before 904, so Trillium-only epochs derive vote fees from the identity balance). SVT can list an epoch but omit a validator: that validator is then filled from Trillium. Cached in `validator_epoch_stats` with `source`; `validator_epochs.source` records `svt` / `trillium` / `rpc`. A source that is down, or a recent epoch not yet published, is `retry`; an old epoch no source has stays `partial`.
- **Pre-334 identity gap:** no source has usable stats before epoch 334; they are terminal `partial` (inflation and MEV only), nothing is written for the identity, the on-chain anchor keeps the balance line right.
- **Freeze on lapse:** without entitlement (or with the module off) existing validator data stays visible and exportable and deletable; sync, Add validator and Find transactions stop (`422 validator_requires_plan`). Re-entitlement resumes from the epoch cursor, older gaps come from Trillium.
- **Elsewhere:** wallet-drift and freshness checks skip validator kinds; transfers are rebuilt by sync.
- **Backup restore of wallets** is the same act as importing them through `POST /api/wallets` and runs the same gates. First the per-user cap: a file with more wallets than `MAX_WALLETS_PER_USER` is refused with `422 wallet_limit_reached` before anything runs (this also bounds the RPC calls below). Then the import guard on every address: a validator pair restores only when the module is on, the user holds the entitlement, and the registry (`checkWalletEligibility`, i.e. `getVoteAccounts`) confirms that the file's identity is the identity of the file's vote account; a plain wallet restores only when the guard passes it, so validator accounts and high-frequency wallets in the file are dropped rather than restored as plain wallets. Dropped entries are counted in `summary.validatorsSkipped` / `summary.walletsSkipped`; a guard outage fails the whole import with `503 wallet_check_unavailable` before anything is wiped. With `WALLET_IMPORT_GUARD_ENABLED=false` (dev/tests) the guard passes everything and answers "not a validator", so validator pairs do not restore there.
