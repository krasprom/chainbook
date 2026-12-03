# Cost-Basis движок: стандарты и план реализации

> Обновлено: 2026-05-30. Регуляторика и форматы экспорта меняются каждый налоговый сезон — даты и точные CSV-схемы перепроверять перед прод-реализацией. Уровни уверенности: **[verified]** — подтверждено первоисточником; **[stable]** — устоявшийся факт; **[verify]** — серая зона / быстро меняется.

## Зачем это нужно

Сейчас Chainbook — единый нормализованный ledger с holdings-реконструкцией и snapshot на дату. Но без cost-basis движка (учёта налоговой базы и расчёта realized gains) мы остаёмся «красивым ledger», а не полноценной бухгалтерией. Все tax-конкуренты (Koinly, CoinTracker, CoinLedger, Awaken) имеют этот движок как базовую фичу; у нас это единственный системный пробел.

Закрытие этого gap превращает Chainbook из «лучшего Solana-ledger'а» в «единственный инструмент, закрывающий все 7 осей одновременно». Дополнительный рычаг: **IRS per-wallet basis mandate с 2026** играет нам на руку — мы уже per-wallet по архитектуре, а большинство конкурентов мигрируют с pooled-модели.

---

## Часть 1. Стандарты учёта cost-basis

### 1.1. Ключевая развязка для архитектуры

В США юридически существуют только **два** режима идентификации проданных лотов: **FIFO** (дефолт) и **Specific Identification (Spec ID)**. **HIFO и LIFO — это не отдельные «методы» в глазах IRS, а стратегии выбора лота внутри Spec ID.** Это критично: чтобы легально применять HIFO/LIFO, движок обязан удовлетворять документарным требованиям Spec ID для каждого disposal. Не выполнили — IRS откатывает на FIFO. **[stable]**

### 1.2. Методы

| Метод | Что списывает | Статус США | Эффект (растущий рынок) |
|---|---|---|---|
| **FIFO** | Самый ранний лот | Дефолт | Макс. realized gain, чаще long-term |
| **LIFO** | Самый поздний лот | Подвид Spec ID | Ниже gain, риск short-term |
| **HIFO** | Лот с макс. basis | Подвид Spec ID | Мин. gain / макс. loss |
| **ACB** (среднее) | — | **Запрещён для крипто** | Разрешён в США только для mutual-fund shares |

**Specific Identification — документарные требования IRS** (Treas. Reg. §1.1012-1, Notice 2014-21). По каждому disposal на момент продажи должны храниться: **[stable]**
1. дата и время приобретения каждого юнита,
2. cost basis (FMV в USD) и FMV на момент приобретения,
3. дата и время disposal,
4. proceeds (FMV в USD) на момент disposal.

→ **Движок обязан хранить lot-level inventory** (каждое приобретение = отдельный лот с timestamp + basis), а не агрегированный per-mint баланс. Spec ID выбор должен фиксироваться и быть воспроизводимым (audit trail), иначе экспорт под HIFO юридически уязвим.

**HIFO не игнорирует holding period** — наивный HIFO может задрать долю short-term gains (ordinary rates до 37%). Продвинутые движки делают «tax-optimized / min-tax» алгоритм с приоритетом long-term лотов.

### 1.3. Realized vs unrealized, holding period

- **Realized gain/loss** — только при **disposal** (продажа, обмен токен→токен, трата). Unrealized (рост в кошельке) не облагается. **[stable]**
- **Holding period:** held **one year or less** → **short-term** (ordinary rates до 37%); **> 1 года** → **long-term** (0/15/20% + возможный 3.8% NIIT). Отсчёт со следующего дня после приобретения по день disposal включительно. **[verified — Form 8949 Part I/II]**

---

## Часть 2. Регуляторика (США, фокус)

### 2.1. Rev. Proc. 2024-28 — per-wallet basis **[verified]**

- **Что изменилось:** отменён «universal / pooled» cost basis (усреднение по всем кошелькам/биржам). С диспозиций **на/после 1 января 2025** базис считается **per-wallet / per-account** — каждый кошелёк ведёт собственный лот-инвентарь.
- **Safe harbor для аллокации unused basis:** налогоплательщик выбирает и документирует план аллокации до 2025-01-01 (на снимок активов на эту дату); сама привязка лотов к кошелькам завершается в течение 2025–2026. Способы: **specific unit allocation** (привязка конкретных лотов) и **global allocation** (правило, напр. «lowest basis first»). Выбор irrevocable, только для capital assets.
- **Импликация для Chainbook:** basis привязан к **(wallet, mint)**, не к юзеру глобально — совпадает с нашей per-wallet/per-mint реконструкцией. Движок должен поддержать **импорт «opening basis» снимка на 2025-01-01** (результат safe-harbor аллокации юзера), от которого считаются последующие disposals. Без этого считаем от неполной истории (та же боль, что `SYNC_MAX_PAGES` cap → выпавшие ранние приходы → drift).

### 2.2. Form 1099-DA **[verified]**

- **Gross proceeds** — обязательно для транзакций на/после 2025-01-01 (первые формы получателям ~17 февраля 2026).
- **Cost basis** — обязательно для **covered** транзакций на/после 2026-01-01; для noncovered — добровольно.
- 2025 — год **penalty relief** (good-faith, без штрафов за ошибки).
- **Импликация:** с tax year 2026 юзеры получат 1099-DA от бирж. Движок должен (а) **reconcile** свои расчёты против 1099-DA и (б) классифицировать disposals как covered/noncovered/no-form для правильного box на 8949. Self-custody Solana активность = почти всегда **noncovered / no-form**.

### 2.3. Form 8949 — структура **[verified — Instructions 2025]**

Колонки (Part I short-term и Part II long-term идентичны):

| Кол. | Заголовок | Содержимое |
|---|---|---|
| (a) | Description of property | Для digital assets — **точное число юнитов + символ** |
| (b) | Date acquired | Дата приобретения (`VARIOUS` допустимо) |
| (c) | Date sold or disposed of | Дата disposal |
| (d) | Proceeds | Выручка USD |
| (e) | Cost or other basis | Базис (вкл. fee приобретения) |
| (f) | Code(s) | Код корректировки |
| (g) | Amount of adjustment | Сумма (отриц. — в скобках) |
| (h) | Gain or (loss) | **(d) − (e) + (g)** |

**Boxes — НОВЫЕ для digital assets с tax year 2025** (критично для экспорта):
- **Part I (short-term):** G — digital asset, basis репортился; H — без basis; **I — digital asset без формы** (типовой кейс self-custody Solana).
- **Part II (long-term):** J — с basis; K — без basis; **L — без формы**.

> С 2025 крипто-disposals идут **не** в классические C/F, а в новые **G/H/I (short) и J/K/L (long)**. Многие экспорты конкурентов, написанные до 2025, ещё мапят в C/F — **Chainbook может сразу делать корректно**, что станет преимуществом для аккуратных юзеров и бухгалтеров. **[verified]**

**Полезные коды col (f):**
- **E** — digital asset transaction costs / selling expenses (т.е. **газ/комиссии disposal**).
- **B** — некорректный basis на 1099-DA (для reconcile против биржевой формы).
- **M** — несколько транзакций агрегированы в строку (для обхода лимитов TurboTax).
- **W** — wash sale (к крипто сегодня **не** применяется, но код есть — задел).

### 2.4. Schedule D

Агрегирует итоги 8949: суммы колонок (d)/(e)/(g)/(h) переносятся раздельно по short-term (Part I) и long-term (Part II), затем нетятся в итоговый capital gain/loss. **[stable]** Точные line numbers переноса новых boxes G–L — **[verify]** на финальной форме 2025.

### 2.5. Wash sale **[verified]**

- **На сегодня (2026) НЕ применяется к крипто** (property, не security; IRC §1091 покрывает только securities).
- **PARITY Act** распространил бы wash-sale + constructive-sale на digital assets; re-released 26 марта 2026, **не принят**.
- **Импликация:** заложить **feature-flag «wash sale: off»** (текущий дефолт) с возможностью включить, не переписывая ядро. Дёшево сейчас, дорого ретрофитить.

### 2.6. Международные режимы (для будущей мультиюрисдикционности) **[stable]**

| Юрисдикция | Метод | Особенности |
|---|---|---|
| **Canada** | ACB (скользящее среднее) | Superficial loss rule (30 дней); 50% inclusion |
| **UK** | Section 104 pooling | Same-day + 30-day bed-&-breakfast rule |
| **Germany** | По сути FIFO; §23 EStG | **>1 года холд → 0% налог** (private sale exemption) |
| **Australia** | Spec ID / FIFO | CGT discount 50% при холде >12 мес |

> Германия особенно релевантна (DE-контекст): §23 EStG даёт полное освобождение при холде >1 года → движку нужен **точный holding-period clock per lot**, иначе теряется главная DE-оптимизация.

---

## Часть 3. Крипто/DeFi специфика

Уровень **[stable]** для общих правил; **[verify]** — серые зоны без прямого IRS guidance (best practice конкурентов, не закон).

### 3.1. Налоговая трактовка операций

| Операция | Трактовка | Связь с Chainbook |
|---|---|---|
| **Swap token→token** | Taxable disposal отдаваемого + приобретение получаемого с basis = FMV. **Одно** disposal-событие | Наш net-collapse `COLLAPSIBLE_TYPES` (SWAP) — ровно нужный gross→net: одно disposal, не N leg'ов |
| **Staking rewards / LST** | Ordinary income @ FMV при receipt (Rev. Rul. 2023-14), FMV → basis. LST (JSOL) как rebase — **[verify]**, спорно | JSOL legs уже нормализованы |
| **Airdrops** | Ordinary income @ FMV при receipt; FMV → basis | |
| **LP deposit/withdraw** | **[verify]** — школа (1) taxable disposal (доминирует, Awaken); (2) no-disposition. Bin-based DLMM серее | DeFi-discovery сейчас **live-only**, нужна историзация событий |
| **Lending (klend)** | Депозит обычно НЕ disposal; проценты = ordinary income; ликвидация залога = disposal | |
| **Perps (Jupiter)** | Обычный capital gain/loss при закрытии; funding = ordinary — **[verify]** | |
| **Wrapping SOL↔wSOL** | Best practice — **НЕ taxable** (тот же актив) — **[verify, lean non-taxable]** | Наш SOL+wSOL collapse экономически и налогово корректен |
| **Transfer между своими кошельками** | **НЕ disposal.** Basis и holding period **переносятся** с лотом | Self-transfer matching через multi-wallet/address-book |

### 3.2. Self-transfer matching (критично для per-wallet basis)

При self-transfer лот «мигрирует» из инвентаря wallet A в wallet B с сохранением `(acquired_date, basis)`. Chainbook видит это on-chain и **должен матчить out-leg одного кошелька с in-leg другого того же юзера**, иначе self-transfer ложно посчитается как disposal+acquire. Наша multi-address contacts / multi-wallet инфра — готовая зацепка.

### 3.3. Fee/gas в базисе **[stable]**

- **Газ на приобретение** (swap-in, mint) → **добавляется к cost basis** (col e).
- **Газ на disposal** (swap-out) → **уменьшает proceeds** или корректировка через **код E** (col f).
- **Газ на self-transfer** → формально не deductible; на практике часто de-minimis — **[verify]**.
- **Solana-специфика:** rent (~0.00204 SOL на ATA) и priority fees. Наш **`is_rent_overhead`** флаг — готовая зацепка: rent либо включать в basis приобретения (если ATA открыт под покупку), либо игнорировать как de-minimis. Сейчас учитываем в wallet-drift, скрываем в UI — для tax-движка они **влияют на basis-математику**, не только на drift.

### 3.4. Best practice конкурентов **[verify — по их публичной доке]**

- **Awaken** — эталон Solana DeFi-декодинга (LP deposit/withdraw, fee accrual, IL, Meteora/Jupiter/Marginfi).
- **CoinTracker** — явно обрабатывает **rent** на Solana.
- **Общий консенсус:** swap = disposal; self-transfer = non-taxable + перенос basis; staking/airdrop = income@FMV→basis; газ disposal → reduces proceeds; wrapping → non-taxable; wash-sale OFF.

> **Перед реализацией:** серые DeFi-зоны (LP, perps, LST rebase, газ self-transfer) согласовать с практикующим crypto-CPA и сверить с Awaken. Это не вопрос кода, а налоговой позиции, которую мы по дефолту занимаем за юзера.

---

## Часть 4. Совместимость и форматы (КРИТИЧНО)

> **Общего отраслевого стандарта НЕТ.** Де-факто «лингва-франка» — **Koinly Universal** и **CoinTracker** транзакционные CSV (обе на паре Sent/Received + Fee + Tag/Label + TxHash). Поддержка обеих закрывает ~80% interop. **[stable]**

### 4.1. Транзакционные CSV (импорт/экспорт «сырья»)

**Koinly Universal CSV** (порядок колонок важен, дата UTC `YYYY-MM-DD HH:mm:ss`) **[verified]**:
```
Date, Sent Amount, Sent Currency, Received Amount, Received Currency,
Fee Amount, Fee Currency, Net Worth Amount, Net Worth Currency,
Label, Description, TxHash
```

**CoinTracker CSV** (дата `MM/DD/YYYY HH:MM:SS`, время опционально; Transfer = только Sent заполнен) **[verified]**:
```
Date, Received Quantity, Received Currency, Sent Quantity, Sent Currency,
Fee Amount, Fee Currency, Tag
```

**CoinTracking** — своя схема (`Type, Buy Amount, Buy Currency, Sell Amount, Sell Currency, Fee, Fee Currency, Exchange, Trade-Group, Comment, Date`), 400+ форматов импорта. **[stable]**

**Crypto Tax Calculator** — Advanced CSV (`Timestamp (UTC), Type, Base Currency, Base Amount, Quote Currency, Quote Amount, Fee Currency, Fee Amount, From, To, ID, Description`) — **[verify]**.

### 4.2. Gains-отчёты (8949-ready)

Все конкуренты экспортируют per-disposal gains CSV примерно с колонками **[stable]**:
```
Asset, Amount/Units, Date Acquired, Date Sold, Proceeds (USD),
Cost Basis (USD), Gain/Loss (USD), Holding Period (ST/LT)
```
плюс **IRS Form 8949 PDF** и **Schedule D summary**.

### 4.3. TurboTax / TaxAct **[verified для лимитов; verify для CSV-схем]**

- TurboTax поддерживает **TXF** и **CSV**. Лимит TurboTax Online — ~**4000** crypto-транзакций (встречаются пути с лимитом 1000 capital gain/loss).
- **Над лимитом** (частый кейс для активных Solana-кошельков — тысячи swaps): репортить **summary totals** + приложить детальный **Form 8949** по почте через **Form 8453**.
- → Движок должен уметь отдавать (1) **агрегированный summary** по box-категориям и (2) **8453-ready 8949 PDF/CSV** как приложение.
- TaxAct импортирует CSV/8949, поддерживает summary при объёме. Точные схемы Intuit/TaxAct меняются каждый сезон — **[verify]** перед реализацией.

---

## Часть 5. План реализации для Chainbook

### 5.1. Что уже играет на нас

| Существующее | Как переиспользуется |
|---|---|
| Per-wallet / per-mint реконструкция | Per-wallet basis (Rev Proc 2024-28) — естественно ложится |
| `COLLAPSIBLE_TYPES` net-collapse (SWAP) | Один экономический disposal вместо N leg'ов |
| SOL+wSOL collapse | Wrapping non-taxable — совпадает |
| `USD_STABLE_MINTS` = 1.00 | Стейбл-disposal даёт ~$0 gain, без oracle-шума |
| `is_rent_overhead` флаг | Решение о капитализации rent в basis |
| `priceHistory` / DefiLlama | FMV для basis (acquire) и proceeds (disposal) |
| multi-wallet / address-book | Self-transfer detection (non-taxable + перенос basis) |
| `snapshot.ts` (holdings на дату) | База для opening-basis import на 2025-01-01 |

### 5.2. Чего не хватает (новое)

1. **Лот-инвентарь.** Новая таблица `lots`: `(id, user_id, wallet_id, mint, acquired_at, units_remaining, units_original, basis_usd_per_unit, basis_total_usd, source_transfer_id, source_kind)`. Текущая per-mint реконструкция баланса недостаточна — нужен lot-level. Питается теми же leg'ами `transfers`.
2. **Disposals + lot-matching.** Новая таблица `disposals`: `(id, user_id, wallet_id, mint, disposed_at, units, proceeds_usd, source_transfer_id, box)` + связочная `disposal_lots` (M:N: какой disposal списал какие лоты, сколько units, какой basis, ST/LT). Audit-trail для Spec ID.
3. **Метод-движок.** FIFO (дефолт) + Spec ID-стратегии (HIFO/LIFO/min-tax), scope **per-wallet по умолчанию**. Метод — настройка юзера, пересчёт по запросу (как `rules.ts`, не в sync-pipeline).
4. **Opening-basis import.** Импорт снимка базиса на 2025-01-01 (safe-harbor аллокация), от которого считаются disposals. Закрывает риск «реконструкция от −∞».
5. **DeFi-историзация.** Главный сложный gap: DeFi-discovery сейчас live-only. Для tax нужна история событий (LP вход/выход/комиссии).
6. **Self-transfer matcher.** out-leg(A) ↔ in-leg(B) одного юзера → миграция лота, не disposal.
7. **Wash-sale feature-flag** (off по умолчанию).
8. **Экспорт — 3 артефакта:**
   - **8949 CSV/PDF** с новыми boxes **G/H/I/J/K/L** (преимущество — конкуренты на C/F);
   - **Koinly Universal + CoinTracker CSV** для interop;
   - **summary totals + Form 8453 8949** для over-limit TurboTax.

### 5.3. Порядок (предлагаемый, поэтапно)

1. **Фаза 1 — ядро (spot-only).** Таблицы `lots`/`disposals`/`disposal_lots`; FIFO-движок per-wallet; питание из `transfers` (swap=disposal, transfer=acquire/transfer); self-transfer matching; газ в basis. Покрывает 90% обычных кошельков без DeFi.
2. **Фаза 2 — методы + экспорт.** Spec ID (HIFO/LIFO/min-tax); 8949 CSV/PDF с boxes G–L; Schedule D summary; Koinly/CoinTracker CSV; over-limit summary + 8453.
3. **Фаза 3 — opening-basis import + reconcile.** Импорт снимка 2025-01-01; reconcile против 1099-DA; covered/noncovered классификация.
4. **Фаза 4 — DeFi историзация.** LP/lending/perps события в лот-инвентаре (+ CPA-валидация налоговых позиций).
5. **Фаза 5 — мультиюрисдикционность.** UK Section 104 pooling, Canada ACB, Germany §23 (1-year clock), Australia CGT discount.

### 5.4. Don't-do (предупреждения)

- **Не агрегируй basis между кошельками.** Rev Proc 2024-28 запретил pooled basis — per-wallet scope обязателен (и это наш маркетинговый рычаг).
- **Не игнорируй holding period в HIFO.** Наивный HIFO задирает short-term gains — нужен min-tax с приоритетом long-term.
- **Не считай self-transfer как disposal.** Иначе ложные realized gains. Матчить через multi-wallet инфру.
- **Не реконструируй лоты от −∞.** При `SYNC_MAX_PAGES` cap ранние приобретения выпадают → отрицательный остаток лотов. Нужен opening-basis anchor (аналог balance-anchor в `dashboard.getTimeseries`).
- **Не занимай налоговую позицию по серым DeFi-зонам без CPA.** LP/perps/LST — это позиция, не код.

---

## Confidence & пробелы

| Утверждение | Уверенность |
|---|---|
| FIFO дефолт; HIFO/LIFO = Spec ID; ACB запрещён в США | **[stable]** |
| Rev Proc 2024-28: per-wallet, safe-harbor, irrevocable | **[verified]** |
| 1099-DA: proceeds 2025, basis 2026, penalty relief | **[verified]** |
| Form 8949 новые boxes G–L, коды (f) | **[verified]** |
| Wash sale НЕ применяется; PARITY Act не принят | **[verified]** |
| Koinly Universal / CoinTracker CSV колонки | **[verified]** |
| TurboTax ~4000 лимит + 8453 workaround | **[verified]** |
| LP / perps / wrapping / LST staking трактовка | **[verify]** — нет прямого IRS guidance |
| Точные line numbers G–L в Schedule D | **[verify]** — финальная форма 2025 |
| TurboTax / TaxAct / CTC точные CSV-схемы | **[verify]** — меняются каждый сезон |

### Источники
- [IRS Rev. Proc. 2024-28](https://www.irs.gov/pub/irs-drop/rp-24-28.pdf)
- [IRS Instructions for Form 8949 (2025)](https://www.irs.gov/instructions/i8949) · [Form 8949 PDF](https://www.irs.gov/pub/irs-pdf/f8949.pdf)
- [IRS Instructions for Form 1099-DA (2026)](https://www.irs.gov/instructions/i1099da) · [Final broker reporting regs](https://www.irs.gov/newsroom/final-regulations-and-related-irs-guidance-for-reporting-by-brokers-on-sales-and-exchanges-of-digital-assets)
- [Withum — End of Universal Cost Basis](https://www.withum.com/resources/the-end-of-the-universal-cost-basis-method-for-digital-assets-and-its-impact-on-you/)
- [Koinly — Rev. Proc. 2024-28 safe harbour](https://koinly.io/blog/irs-revenue-procedure-crypto-depot/) · [Koinly Universal CSV](https://support.koinly.io/en/articles/9489976-how-to-create-a-custom-csv-file-with-your-data)
- [CoinTracker CSV format](https://support.cointracker.io/hc/en-us/articles/4413071299729-Convert-your-transaction-history-to-CoinTracker-CSV)
- [ChainwiseCPA — Crypto wash sale 2026](https://chainwisecpa.com/crypto-wash-sale-2026/) · [CoinDesk — PARITY Act, Apr 2026](https://www.coindesk.com/policy/2026/04/13/u-s-lawmakers-take-another-swing-at-crypto-tax-policy-with-revised-bill)
- [bitcoin.tax — TurboTax 4000 limit](https://bitcointaxes.zendesk.com/hc/en-us/articles/360016153154)
