# Capital gains export (multi-jurisdiction: US 8949 + DE Anlage SO) — design

> Дата: 2026-06-02. Статус: **draft, на ревью** (учтены ревью + мультиюрисдикционность 2026-06-02). Налоговые правила и CSV-схемы меняются каждый сезон — перепроверять перед прод-релизом (см. `docs/cost-basis.md`).

## Контекст и цель

Сейчас единственный формат экспорта — **Koinly Universal CSV** (транзакционный список). Пайплайн: `extract(userId, filter)` → `TaxEvent[]` → `formatter.build(events)` → CSV (`services/tax-export/`).

Добавляем **отчёт о реализованных прибылях** (capital gains) — принципиально другой артефакт: не список транзакций, а per-disposal proceeds/basis/gain. Ему нужен новый слой — **FIFO cost-basis движок** (в `docs/cost-basis.md` — неотстроенная Фаза 1).

Отчёт **мультиюрисдикционный** изначально (решение #17): движок строится вокруг `Jurisdiction`-абстракции. На этот заход реализуем **US** (Form 8949, per-wallet) и **DE** (Anlage SO §23, per-person); **UK** (Section 104) и **CH** (wealth-valuation) — стратегии-заглушки с готовым интерфейсом. US и DE делят один FIFO-matcher, различаясь scope'ом и форматтером.

Заход — осознанный MVP: движок считается **in-memory при каждом экспорте**, без персистентных таблиц лотов. Закрывает spot-кошельки (90% кейсов) без DeFi-историзации.

## Зафиксированные решения

| # | Решение | Выбор |
|---|---|---|
| 1 | Объём движка | **In-memory FIFO при экспорте**, без новых таблиц лотов |
| 2 | Метод списания | **FIFO only** (дефолт IRS; HIFO/LIFO/Spec ID — вне scope) |
| 3 | Артефакт | **CSV** gains-отчёт (не PDF) |
| 4 | Scope базиса | **Зависит от юрисдикции** (см. #17): US — строго per-wallet `(walletId, mint)` (Rev Proc 2024-28); DE — per-person pooled `(mint)`. Параметр `scope` движка. |
| 5 | Self-transfer | **Миграция лота** между internal-кошельками с сохранением `acquiredAt` + `basisPerUnit` |
| 6 | internal-флаг | **Полный rename** `contacts.is_me` → `contacts.internal` + новое `wallets.internal` (default true) |
| 7 | Missing basis | История обрезана / лот в минус → **basis $0 + caveat** |
| 8 | Missing proceeds | Нет цены disposal → строку **не эмитим**, шлём в **caveats** (unresolved, как «Pull price») |
| 9 | Untracked OUT | **Пользовательский тоггл**: (a) лот выходит без gain + заметка *[default]* · (b) считать disposal |
| 10 | Untracked IN | **Пользовательский тоггл**: (a) basis $0 + caveat *[default]* · (b) basis = FMV на дату прихода |
| 11 | 8949 Boxes | Self-custody Solana = noncovered/no-form → **I** (short) / **L** (long), хардкодом |
| 12 | Holding period | **Календарное правило** (не `>365 дней`): отсчёт со след. дня после acquisition по дату disposal. >1 года → long-term. Boundary-тесты обязательны (leap year, same-date) |
| 13 | Fee/gas в cost-basis | **MVP**: газ/комиссии корректируют basis (acquire) / proceeds (disposal) **в USD**; SOL-газ **не** реализуется как отдельный micro-disposal (de-minimis, как rent у CoinTracker). Тоггл-альтернатива — игнорировать fee в cost-basis вовсе. *(решение за юзером — см. Открытые вопросы)* |
| 14 | Hidden-строки | В инвентарь идут все реальные движения. Дропаем только `is_spam`/`is_blocked`; **`visible=false` (user-hide) НЕ дропаем** — иначе скрытие в UI коррумпирует лоты. (Отличие от текущего `buildTaxEvents`, который режет `!visible`.) |
| 15 | Точность сумм | Количество лотов считаем в **raw integer base units** (`amount_raw`), не во float — float-аккумуляция даёт дрейф на token decimals. USD — в number с trim. |
| 16 | UI-структура | Form 8949 — **отдельная самостоятельная секция** Reports («Capital gains accounting»), визуально и функционально отделённая от простого транзакционного экспорта «Download CSV» (Koinly). Своя панель контролов, кавеатов и метрик. |
| 17 | Мультиюрисдикционность | Движок строится вокруг **Jurisdiction-абстракции** `{ scope, matcher, formatter, taxRule }`. Реализуем сейчас **US** (per-wallet/FIFO/8949) и **DE** (per-person/FIFO/§23/Anlage SO). **UK** (Section 104 pooling/SA108) и **CH** (0% CGT → wealth-valuation) — стратегии-**заглушки** с интерфейсом, бросают `not_implemented`. US и DE делят один FIFO-matcher; различие — `scope` + formatter. |
| 18 | DE-правило (§23 EStG) | Холд **>1 года → steuerfrei** (gain не облагается, тот же календарный clock). ≤1 года → steuerpflichtig (sonstige Einkünfte). **Freigrenze €1000/год** (всё или ничего). Scope per-person pooled. Формат — Anlage-SO-style CSV (Anschaffung/Veräußerung/Haltedauer/Gewinn/steuerfrei). |
| 19 | CH-модель | Частный инвестор: **прирост капитала не облагается**. Вместо gains-отчёта — снимок стоимости холдингов на 31.12 (Steuerwert) для налога на богатство, переиспользует `snapshot.ts`. На этот заход — **заглушка** (`not_implemented`), реализация позже. |
| 20 | Валюта | Движок считает в **USD** (база DefiLlama). DE/UK требуют EUR/GBP — holding-period-классификация (steuerfrei) валютонезависима и корректна, но суммы в USD → **caveat «convert to local currency»**. FX-конвертация — follow-up. |
| 21 | Выбор юрисдикции | Дропдаун **Jurisdiction** в секции Capital gains (US / DE / UK*/ CH* — `*` = «coming soon», задизейблены). Драйвит `format`-параметр gains-пайплайна. |

## Архитектура

Два параллельных IR и две pipeline-ветки, выбираемые форматом. Gains-ветка параметризуется юрисдикцией (`scope` + formatter):

```
                                   ┌─ pipeline 'transactions' ─┐
format=koinly        → extract ──→ TaxEvent[] ──→ koinly.build ──→ CSV
                                   └───────────────────────────┘

                                   ┌─ pipeline 'gains' ──────────────────────────────────────┐
format=us-8949       → loadInternalHistory ─┐                                                  │
format=de-anlage-so  → loadInternalHistory ─┼→ nettedGroups(scope) → computeDisposals(scope) →
                                            │     RealizedLine[] → <jurisdiction>.build → CSV   │
format=uk-sa108 / ch-valuation → 501 not_implemented (заглушки)                                │
                                   └──────────────────────────────────────────────────────────┘
```

`Formatter`/`GainsFormatter` несут дискриминатор `pipeline: 'transactions' | 'gains'`; gains-форматтер дополнительно несёт `scope` + `matcher` + `jurisdiction`. `routes/reports.ts` ветвит по `pipeline`, а внутри gains — по `scope`/`enabled`. Netting и FIFO-движок переиспользуются всеми FIFO-юрисдикциями (US/DE).

---

## Workstream A — internal-флаг (schema + rename)

Цель: явно различать **internal** (кошельки/адреса компании) и контрагентов. Переводы между internal-адресами — не disposal.

### Миграция `0016_internal_flag.sql`
- `ALTER TABLE contacts RENAME COLUMN is_me TO internal;` (идемпотентно через проверку `information_schema`).
- `ALTER TABLE wallets ADD COLUMN IF NOT EXISTS internal boolean NOT NULL DEFAULT true;`

### Backend
- `db/schema.ts`: `contacts.internal` (был `isMe`) + коммент-правки; `wallets.internal`.
- `routes/contacts.ts`: zod `internal` в create/update **+ legacy-алиас**: payload `isMe` и query `?is_me=` принимаются и маппятся в `internal` (фронт может задеплоиться раздельно); новый канон — `internal`/`?internal=`. Сериализатор отдаёт `internal`.
- `routes/wallets.ts`: принять/вернуть `internal` (default true) в create/update; **`toPublic`/list-сериализатор** добавляет поле.
- `services/sync.ts`: trusted-set — `eq(contacts.internal, true)` (оба запроса, строки ~611/617).
- `services/spam-detector.ts`: коммент `is_me` → `internal`.
- `services/backup.ts`: **bump версии формата бэкапа**; export/import contact-поля `internal` **и wallet-поля `internal`** (сейчас wallet-schema его не содержит); import zod принимает legacy `isMe` как алиас → `internal`, отсутствующий wallet `internal` → `true`.

### Frontend
- `types/api.ts`: `Contact.internal`, `Wallet.internal`.
- `composables/useContacts.ts`, `useWallets.ts`: проброс `internal` (+ query-параметр).
- `components/config/AddressBookTab.vue`, `contacts/ContactDialog.vue`: чекбокс «me» → **«Internal»**.
- `components/config/WalletsTab.vue`: новый тоггл **«Internal»** на каждом кошельке (default on).

### Internal-множество (используется движком)
Адреса `wallets WHERE internal=true` ∪ `contacts WHERE internal=true` (+ их `contact_addresses`). Кошельки с `internal=false` (watched/чужие) в налоговый инвентарь **не входят вообще**.

---

## Workstream B — FIFO cost-basis движок (`services/tax-export/cost-basis.ts`, новый)

### Переиспользование netting
`extract.ts` уже делает per-signature netting (SOL+wSOL collapse, fee-extraction, стейбл-пиннинг). Выносим общий core:

```ts
nettedGroups(rows: LedgerRow[], opts: { perWallet: boolean }): NettedGroup[]
```
- `perWallet=false` — текущее поведение, потребляет `buildTaxEvents` (Koinly не регрессирует).
- `perWallet=true` — группировка по `(signature, walletId)`; потребляет движок.

**Обязательные предусловия рефактора (иначе регрессия Koinly / нерабочий matching):**
- `LedgerRow` **сейчас не содержит `walletId`** — расширить интерфейс, `select`, и map в `extract()`. Без этого `perWallet:true` невозможен.
- `LedgerRow`/`NetLeg` несут **`amountRaw` (bigint base units)** для FIFO-математики (см. решение #15); `amount`/float — только для отображения.
- **Хвостовая проверка Koinly:** до рефактора добавить regression-тест «self-transfer между двумя кошельками в одном экспорте остаётся схлопнутым в Koinly» (perWallet=false неттит глобально по signature). После выноса — прогнать.
- **Фильтрация строк для движка иная:** дропаем только `is_spam`/`is_blocked`; `visible=false` **оставляем** (решение #14). Koinly-путь сохраняет текущую фильтрацию (`!visible` режет).

`NettedGroup = { signature, walletId, ts, type, counterpartyAddr, fee, netOut: NetLeg[], netIn: NetLeg[] }`. `NetLeg` несёт `{ mint, currency, amount, amountRaw, usd: number|null, decimals, symbol }` — FMV для proceeds/basis + raw units для лотов.

### Инвентарь
```ts
type Lot = { acquiredAt: Date; unitsRemaining: bigint; basisPerUnit: number; basisIsZero: boolean };
type Inventory = Map<string /* `${walletId}:${mint}` */, Lot[]>;  // FIFO: shift с головы
```
`unitsRemaining` — raw base units (bigint, решение #15). `basisPerUnit` — USD на **одну raw-единицу** (делим basisTotal на raw units).

### Обработка (вся история всех internal-кошельков, хронологически)
Загрузка — **без** period/wallet фильтра (базис требует полной истории; лот в X мог мигрировать из Y). Фильтр применяется только к тому, какие disposals попадут в отчёт. Строки фильтруем: дроп `is_spam`/`is_blocked`, **`visible=false` оставляем** (решение #14).

Для каждой signature (отсортировано по `ts`, затем `signature`). **Порядок внутри signature фиксирован: self-transfer → disposal → acquire** (нельзя «купить перед продажей» в одном tx):
1. **Self-transfer match** (cross-wallet): если в signature есть net-out mint M в кошельке A (internal) и net-in mint M в B (internal) с совпадающей raw-суммой (точное равенство base units; tolerance только на газ-несовпадение SOL) → **миграция лота**. FIFO-снимаем units из `A:M`, push в `B:M` с тем же `acquiredAt`/`basisPerUnit`. Не disposal. Детект по присутствию двух легов одной signature — **требует, чтобы оба кошелька были синканы**; для SPL через **закрытую ATA** второй лег может отсутствовать (`ata-transfers` покрывает только открытые ATA) → попадёт в untracked-ветку ниже (тоггл). Зафиксировано в known limitations.
2. **Disposal** (net-out, контрагент внешний): `proceeds = usd` (минус газ disposal в USD, если оценён — решение #13). FIFO-списываем лоты; на каждую пару (disposal × лот) — `Disposal`-строка с `acquiredAt` лота. `gain = proceedsPortion − basisPortion`. Holding period от `lot.acquiredAt` до `ts` (календарно).
3. **Acquire** (net-in, контрагент внешний): новый лот, `basisTotal = usd + газ приобретения в USD` (решение #13). `usd==null` → `basisPerUnit=0, basisIsZero=true` + caveat (`zero_basis`).
4. **Swap** (есть и net-out, и net-in, оба внешние) = шаг 2 (disposal отдаваемого) **затем** шаг 3 (acquire получаемого, basis = FMV).
5. **Lot underflow** (списываем больше, чем в инвентаре — история обрезана): доступное списываем нормально, на shortfall — `Disposal` с `basis=0, basisIsZero=true` + caveat (`lot_underflow`).
6. **Missing proceeds** (`usd==null` на disposal): `Disposal` **не эмитим**, шлём caveat (`missing_proceeds`, resolvable — UI предложит Pull price).

### Граничные политики (тогглы экспорта)
Срабатывают, когда у перевода есть только **одно** плечо в наших данных, а контрагент = **internal-flagged адрес** (`contacts.internal=true` или его `contact_addresses`). Важно: internal-**контакт ≠ синканный кошелёк** — он не даёт `walletId` и второго лега, поэтому полноценная миграция лота (шаг 1) невозможна; эти случаи и обрабатывают тогглы.
- **Untracked OUT** (net-out на internal-контакт, in-leg не виден):
  - `migrate` *[default]*: FIFO-снимаем лот из источника **без realized gain** + заметка (`migrated_out`).
  - `dispose`: трактуем как обычный disposal (шаг 2).
- **Untracked IN** (net-in с internal-контакта, базиса миграции нет):
  - `zero` *[default]*: лот с `basisPerUnit=0, basisIsZero=true` + caveat.
  - `fmv`: лот с `basisPerUnit = FMV` на дату прихода.

### Выход — `RealizedLine` (юрисдикционно-нейтральный)
Движок отдаёт **generic realized-строки** (без `term`/`box` — это юрисдикционные аннотации, их вычисляет formatter). `scope` определяет ключ инвентаря и режим netting.
```ts
interface RealizedLine {
  walletId: string | null;        // null для per-person pooled (DE)
  mint: string; symbol: string; unitsRaw: bigint; decimals: number;
  acquiredAt: Date; disposedAt: Date;
  proceedsUsd: number; basisUsd: number; gainUsd: number;
  txHash: string;
  basisIsZero: boolean;           // для метрики «$0-basis rows»
}
```
`computeDisposals(groups, { scope, internalAddresses, untrackedOut, untrackedIn })`. `scope: 'per-wallet' | 'per-person'` → ключ инвентаря `${walletId} ${mint}` либо `person ${mint}`; для `per-person` netting берётся `perWallet=false` (self-transfer one-sig нетится в ноль автоматически), cross-wallet миграция не нужна. Фильтр по `walletIds`+`[from,to)` применяется к выходным строкам.

Юрисдикционные поля (`term`/`box` для US, `Haltedauer`/`steuerfrei` для DE) вычисляет **formatter** из `acquiredAt`/`disposedAt`. **Box I/L хардкодим** в US-formatter (self-custody noncovered/no-form); broker/CEX-reported строки не классифицируются (вне scope, caveat).

---

## Workstream C — Jurisdiction-форматтеры (`services/tax-export/jurisdictions/`)

`GainsFormatter` расширяется юрисдикционными полями:
```ts
interface GainsFormatter {
  id: string;                     // 'us-8949' | 'de-anlage-so' | 'uk-sa108' | 'ch-valuation'
  pipeline: 'gains';
  scope: 'per-wallet' | 'per-person';
  matcher: 'fifo' | 'section104' | 'none';
  jurisdiction: { id: 'us'|'de'|'uk'|'ch'; label: string; enabled: boolean };
  filename: (ctx) => string;
  build: (lines: RealizedLine[]) => { columns: string[]; rows: string[][] };
}
```
Реестр gains-форматтеров **= список юрисдикций** (frontend строит из них дропдаун).

### US — `us-8949.ts` (`scope: per-wallet`, `matcher: fifo`, `enabled`)
Колонки: `Description, Date Acquired, Date Sold, Proceeds (USD), Cost Basis (USD), Gain/Loss (USD), Term, 8949 Box, TxHash`. `term`=Short/Long и `box`=I/L вычисляются из дат (календарное правило #12). Сорт: term (short→long) → `disposedAt` → `txHash`. Файл `chainbook-us-8949-<label>-<range>.csv`.

### DE — `de-anlage-so.ts` (`scope: per-person`, `matcher: fifo`, `enabled`)
Колонки: `Bezeichnung, Anschaffungsdatum, Veräußerungsdatum, Haltedauer (Tage), Erlös (USD), Anschaffungskosten (USD), Gewinn/Verlust (USD), steuerfrei (§23), TxHash`. `steuerfrei = held > 1 год` (тот же clock). `Haltedauer` — дни. Сорт: `disposedAt` → `txHash`. Файл `chainbook-de-anlage-so-<label>-<range>.csv`. **Caveat**: суммы в USD — конвертировать в EUR; §23 Freigrenze €1000 — итоговая агрегация, выводится заметкой.

### UK / CH — заглушки (`enabled: false`)
- `uk-sa108.ts` — `matcher: section104`. `build` бросает/возвращает «not implemented»; в UI задизейблен.
- `ch-valuation.ts` — `matcher: none`. CH не использует gains-движок (0% CGT); реальная реализация — wealth-valuation через `snapshot.ts`. Сейчас заглушка, в UI «coming soon».

`registry.ts`: gains-форматтеры US/DE регистрируются `enabled:true`, UK/CH — `enabled:false` (видны в дропдауне, но задизейблены).

---

## Workstream D — route + pipeline-дискриминатор (`routes/reports.ts`)

- `format` zod расширяется до всех id реестра: `z.enum(['koinly', 'us-8949', 'de-anlage-so', 'uk-sa108', 'ch-valuation'])` (или `z.string()` + проверка через `getFormatter`).
- Новые query-параметры (gains-пайплайн, с дефолтами): `untrackedOut ∈ {migrate, dispose}`, `untrackedIn ∈ {zero, fmv}`.
- Ветвление по `getFormatter(format).pipeline`:
  - `'transactions'` → текущий путь (`extract` → `build`).
  - `'gains'` → если `formatter.jurisdiction.enabled === false` или `matcher !== 'fifo'` → **501 `not_implemented`** (UK/CH). Иначе `runGains(userId, scope, { walletIds, from, to }, toggles)` где `scope = formatter.scope` → `RealizedLine[]` → `formatter.build`. `runGains` выбирает netting-режим по scope (`per-wallet`→perWallet=true, `per-person`→false).
- `?caveats=1` для gains — **отдельный путь**: грузит полную internal-историю, прогоняет matcher по `scope`, фильтрует строки/кавеаты по scope/period. Koinly-probe остаётся прежним.

---

## Workstream E — frontend (`views/ReportsView.vue` → **две раздельные секции**)

Form 8949 — полноценная бухгалтерия, поэтому это **отдельная самостоятельная секция**, а не ещё одна опция в Format-дропдауне (решение #16). `format=form8949` в Koinly-селектор **не добавляется**. Структура view:

```
Reports
├── Section 1 · «Export for tax tools» (транзакционный CSV)
│     Format (Koinly Universal) · Period · Wallets · ↓ Download CSV
│     └── caveats-панель: Missing prices / Hidden rows / Multi-leg splits (как сейчас)
│
└── Section 2 · «Capital gains accounting (beta)»  ← НОВОЕ
      Jurisdiction (US / DE / UK* / CH*) · Period · Wallets · Untracked out · Untracked in · ↓ Download CSV
      └── gains-панель: $0-basis rows / Missing proceeds / Lot underflow / Realized gain total
      └── disclosure-нота (по юрисдикции): US «Best-effort FIFO, per-wallet…»; DE «FIFO per-person, §23 >1J steuerfrei, суммы в USD — конвертировать в EUR».
```

- **Jurisdiction-дропдаун** (решение #21): строится из gains-реестра. US/DE активны; UK/CH — `disabled` с «coming soon». Выбор драйвит `format` (id формата) и disclosure-ноту. Смена юрисдикции → re-probe.
- Секции визуально разделены (отдельные карточки/заголовки). Период и кошельки — **свои на каждую секцию**. Кошельки в gains относятся к internal-wallets; для DE (per-person) wallet-фильтр сужает только вывод, базис всё равно pooled.
- Section 2 — свои рефы состояния (jurisdiction/period/wallets/untrackedOut/untrackedIn), свой gains-probe, сборка `buildQuery` с `format=<jurisdiction id>`.
- Контролы Section 1 рефакторятся минимально (остаются как есть, просто переезжают в именованную карточку).
- Скелетон/фикс-контейнеры метрик (недавняя правка) переиспользуются в обеих панелях.
- Watch на тоггл/period/wallet-рефы Section 2 → отдельный `scheduleCaveatProbe` для gains.
- Новые метрик-тайлы gains: **«$0-basis rows»** (из `basisIsZero`), **«Missing proceeds»**, **«Realized gain (period)»**. Кавеаты gains текут через свой массив (kind'ы из расширения ниже).

### Разбиение компонентов (ReportsView уже 626 строк)
Две независимые секции в одном файле раздуют его за 1000 строк. Выносим:
- `components/reports/TransactionExportCard.vue` — Section 1 (Koinly): контролы + текущая caveats-логика (probe, Pull-all, resolve). Переезд существующего кода почти as-is.
- `components/reports/CapitalGainsCard.vue` — Section 2 (8949): свои period/wallets/toggles, gains-probe, gains-метрики/кавеаты, download.
- `components/reports/CaveatsPanel.vue` (опционально) — общий рендер метрик-тайлов + skeleton + refresh-overlay, параметризуется списком тайлов и кавеатов (переиспользуется обеими карточками; туда же переезжает недавняя правка фикс-контейнеров/скелетона).
- `ReportsView.vue` становится тонким контейнером: header + две карточки.

### Caveats — расширение
Gains-движок порождает **свои** kind'ы с отдельной семантикой (не путать с Koinly `no_price` = «Net Worth blank»):
- `missing_proceeds` — disposal без цены, строка не эмитится, resolvable (Pull price).
- `zero_basis` — acquire/underflow без basis → $0 (нужна ручная проверка).
- `lot_underflow` — disposal превысил инвентарь (история обрезана).
- `migrated_out` / `migrated_in_no_basis` — заметки по untracked-плечам тогглов.
- `broker_unclassified` — строка могла быть broker-reported (box не определён) — на будущее.
`skipped_hidden` переиспользуется (но теперь только `is_spam`/`is_blocked`, не `visible=false`).

---

## Тестирование

Чистые unit-тесты движка (без БД, стиль `buildTaxEvents.test.ts`):
- buy → sell, ST gain; buy → hold >1y → sell, LT gain (Box I vs L).
- **Holding-period boundary** (календарно): acquired `2025-01-01` → disposed `2026-01-01` = short; `2026-01-02` = long; leap-year кейс.
- Multi-lot FIFO: один disposal списывает 2+ лота → 2+ строки с разными `acquiredAt`.
- **Swap внутри одной signature: disposal списывается ДО acquire** (нельзя купить-перед-продажей); same-mint swap-роут не ломает FIFO.
- Self-transfer (cross-wallet, same sig) → миграция лота, не disposal; basis+дата сохранены.
- Lot underflow → basis $0 + caveat.
- Missing proceeds → строки нет, есть caveat.
- Untracked OUT: `migrate` vs `dispose` дают разный результат.
- Untracked IN: `zero` vs `fmv` дают разный basis.
- Stablecoin disposal → ~$0 gain (пиннинг к $1).
- **`visible=false` (user-hide) учитывается в инвентаре**; `is_spam`/`is_blocked` — нет.
- **raw-units FIFO**: дробное списание не даёт float-дрейфа (контрольный кейс с длинным decimals).
- **scope=per-person (DE)**: same-signature self-transfer между двумя internal-кошельками автоматически нетится в ноль (perWallet=false), базис не дублируется.
- **DE §23**: held >1 года → `steuerfrei=true`; ровно 1 год → `false`. Held-период в днях верный.
- **Jurisdiction dispatch**: `us-8949` и `de-anlage-so` отдают разные колонки/scope; `uk-sa108`/`ch-valuation` → 501 `not_implemented`.

**Регрессия Koinly (до рефактора `nettedGroups`):** self-transfer между двумя кошельками в одном экспорте остаётся **схлопнутым** (perWallet=false). Formatter-тесты: US `RealizedLine[]`→8949-колонки; DE → Anlage-SO-колонки + steuerfrei. Route-тест: `format=us-8949`/`de-anlage-so` отдают CSV; `untrackedOut/In` меняют цифры; UK/CH → 501.

---

## Границы (YAGNI на этот заход)

Вне scope: персистентные таблицы `lots`/`disposals`, HIFO/LIFO/Spec ID, opening-basis import (2025-01-01 safe-harbor), DeFi-историзация (LP/lending/perps), PDF-формы, Schedule D / итоговые summary-формы, TurboTax 8453 over-limit, covered/noncovered reconcile против 1099-DA. **UK** (Section 104 pooling) и **CH** (wealth-valuation) — только интерфейс-заглушки, не реализация. **FX-конвертация** USD→EUR/GBP — follow-up.

## Known limitations (документировать в выводе/нотах)
- Базис считается от загруженной истории; при `SYNC_MAX_PAGES` cap ранние приобретения выпадают → lot underflow → $0 basis (аналог drift в `dashboard.getTimeseries`). Лечение — глубже sync / будущий opening-basis import.
- Self-transfer детект cross-wallet полагается на синканность обоих кошельков. **SPL через закрытую ATA** (`ata-transfers` покрывает только открытые ATA) может дать только одно плечо → уйдёт в untracked-ветку (тоггл), а не в чистую миграцию. Для надёжной миграции — оба root-кошелька синканы и ATA активна, либо internal-flag на адресе.
- Газ self-transfer не капитализируется (de-minimis). Газ как micro-disposal SOL не реализуется (решение #13).
- Box I/L хардкод верен только для self-custody noncovered; broker-reported строки не классифицируются (вне MVP scope).
- Базис пулится корректно per-wallet, но без opening-basis anchor — для строгого Rev Proc 2024-28 нужен импорт снимка 2025-01-01 (Фаза 3 cost-basis).
- **Валюта**: все суммы в USD. DE (Anlage SO) требует EUR — holding-period-классификация (steuerfrei) корректна, но числа надо конвертировать; FX-конвертация — follow-up. Caveat выводится в DE-отчёте.
- **DE per-wallet vs per-person**: берём per-person pooled FIFO (распространённый дефолт). BMF-трактовка walletbezogen FIFO — альтернатива; задокументировать как опцию на будущее.
- **DE Freigrenze €1000**: выводим итоговую сумму gains заметкой; автоприменение порога (всё/ничего) — на стороне бухгалтера/follow-up.
- **UK/CH** — стратегии-заглушки: UK Section 104 pooling и CH wealth-valuation **не реализованы**, в UI «coming soon».
- Серые DeFi-зоны вне движка (live-only адаптеры).

## Решённые вопросы
1. **Fee/gas в cost-basis (#13)** — газ корректирует basis/proceeds в USD, без SOL micro-disposal. ✅
2. **Метрик-тайл «$0-basis rows»** — да, в gains-панели. ✅
3. **Боксы только I/L** (self-custody) на MVP, broker/CEX-классификация — вне scope. ✅
4. **UI-разделение (#16)** — Capital gains = **отдельная самостоятельная секция** в Reports, отделённая от простого транзакционного «Download CSV». ✅
5. **Мультиюрисдикционность (#17–21)** — Jurisdiction-абстракция; US + DE реализуем сейчас, UK + CH — заглушки; CH = частный инвестор (0% CGT + wealth-valuation позже). ✅

## Файлы

**Новые:** `services/tax-export/netting.ts`, `services/tax-export/cost-basis.ts` (FIFO matcher, scope-параметр), `services/tax-export/gains.ts` (оркестрация), `services/tax-export/jurisdictions/us-8949.ts`, `de-anlage-so.ts`, `uk-sa108.ts` (заглушка), `ch-valuation.ts` (заглушка), `db/drizzle/0016_internal_flag.sql`, фронт `components/reports/CapitalGainsCard.vue` + `TransactionExportCard.vue` (+ опц. `CaveatsPanel.vue`), тесты.
**Правки:** `services/tax-export/extract.ts` (consume `nettedGroups`, `walletId`/`amountRaw` в `LedgerRow`), `formats/koinly.ts` (Formatter/GainsFormatter discriminator) + `registry.ts` (gains-форматтеры = юрисдикции), `events.ts` (CaveatKind, `RealizedLine` IR), `routes/reports.ts`, `routes/contacts.ts`, `routes/wallets.ts`, `services/sync.ts`, `services/spam-detector.ts`, `services/backup.ts`, `db/schema.ts` (+ `meta/_journal.json`), фронт: `ReportsView.vue` (тонкий контейнер), `WalletsTab.vue`, `AddressBookTab.vue`, `ContactDialog.vue`, `types/api.ts`, `composables/useContacts.ts`, `useWallets.ts`.
