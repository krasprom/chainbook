# Открытые инструменты Solana для интеграции в Chainbook

> Research-сводка от 2026-05-29. Два раунда:
> **Раунд 1** — открытые tools экосистемы, которые можно добавить.
> **Раунд 2** — свободное/OSS, что можно добавить ИЛИ чем заменить существующее (фокус на снижении зависимости от платного Helius $499/mo).
>
> Это снимок на дату исследования. Перед интеграцией перепроверять актуальность лимитов/лицензий/доступности API.

---

## Раунд 1 — открытые tools для интеграции

### 1. Data / Indexing APIs

| Инструмент | Тип | Что даёт | Открытость / Free tier | Rate limits | Релевантность |
|---|---|---|---|---|---|
| **Helius** *(уже в проекте)* | RPC + REST | Enhanced TX parsing, DAS, Wallet API, batch-identity | Business plan ($499/mo) | — | — (текущий) |
| **Alchemy Solana** | RPC + REST | Archive data, getTransactions, DAS, NFT metadata | Самый щедрый free tier | ~330M CU/мес | **Medium** — fallback при лимитах Helius, DAS совместим |
| **QuickNode** | RPC + Add-ons | JSON-RPC + marketplace плагины (Raydium/Orca/DAS) | 10M credits/мес | ~10 req/s | **Low** — дороже для mono-Solana |
| **Shyft** | REST + gRPC | Parsed TX, decoded txs, gRPC streaming | Free key; **история только 3-4 дня** | — | **Low** — история слишком короткая для ledger |
| **Flipside Crypto** | SQL + API | Полная история через SQL, pre-labeled адреса | Free SQL, open dbt-модели | неск. req/min | **Medium** — bulk labeled-addresses, ad-hoc анализ |
| **Vybe Network** | REST + WS | Wallet PnL, transfers, 50+ DeFi протоколов | Free: 4 req/min, 12k credits/мес | 4 req/min | **Medium** — готовые PnL/DeFi-агрегаты |
| **Solana JSON-RPC** *(native)* | RPC | `getSignaturesForAddress`, `getInflationReward`, балансы | Полностью бесплатен | по провайдеру | **High** — уже в ATA path; `getInflationReward` для stake rewards |

### 2. Price / Market Data

| Инструмент | Тип | Что даёт | Free tier | Limits | Релевантность |
|---|---|---|---|---|---|
| **DefiLlama** *(уже)* | REST | Historical + current по mint | Бесплатен, OSS | ~10 req/s | — (текущий) |
| **Jupiter Price API v3** | REST | Last-swap цены, длинный хвост токенов | Free 1 req/s с ключом | 60 req/min | **High** — замена DefiLlama где NULL (мем-токены) |
| **Birdeye** | REST | OHLCV, historical, portfolio value | 30k CU/мес, 1 req/s | 1 req/s | **Medium** — исторические OHLCV, жёсткие лимиты |
| **CoinGecko** | REST | 10k+ монет, market cap | 100 calls/min, 10k/мес | 100/min | **Medium** — fallback для SOL/mSOL/jitoSOL |
| **Pyth Network** | Oracle + REST | Sub-second цены, 500+ фидов | Free до июля 2026 | — | **Low** — оракул для on-chain, не для off-chain tracker |
| **CoinMarketCap** | REST | Prices, OHLCV | 10k calls/мес, historical платно | ~333/day | **Low** — квоты малы, история за paywall |

### 3. Token Metadata / Lists / Logos

| Инструмент | Тип | Что даёт | Открытость | Релевантность |
|---|---|---|---|---|
| **Jupiter Tokens API v2** | REST | Name/symbol/decimals/logo/verified, теги lst/stocks | Free с ключом | **High** — дополнение к DAS для токенов без Metaplex |
| **Metaplex DAS API** | RPC | `getAsset`, metadata + logo (NFT, cNFT, Token-2022) | Free через Helius | **High** — уже в `adapters/symbols.ts` |
| **jup-ag/token-list** | dataset + CDN | Актуальный список токенов | OSS, CDN без auth | **Medium** — static fallback символов/логотипов |
| **solana-labs/token-list** | dataset | 600+ токенов | OSS, **заархивирован** | **Low** — устарел |

### 4. DeFi Position Discovery (ещё НЕ интегрировано)

| Протокол | SDK / API | Discovery | Сложность | Релевантность |
|---|---|---|---|---|
| **Drift** | `@drift-labs/sdk` | perp/spot/orders/PnL по wallet | Высокая (WS/polling) | **High** — крупнейшая perp DEX |
| **Save (Solend)** | `solend-sdk` | `getObligationByWallet` | Средняя | **High** — старейший lending, большая база |
| **MarginFi** | `marginfi-client-v2` | obligations per bank | Средняя | **High** — TVL ~Kamino lending |
| **Orca Whirlpool** | `@orca-so/whirlpools` | позиции как NFT + DAS scan | Средняя | **High** — крупнейший CLMM |
| **Sanctum** | REST `/v4/.../current-assets` | все LST одним вызовом | Низкая | **High** — стандарт LST-агрегации |
| **Raydium** | `raydium-sdk-V2` | CLMM/AMM positions | Средняя-высокая | **Medium** — позиции реже чем Orca |
| **Lulo** | REST | агрегат Kamino/Solend/MarginFi/Drift | Средняя | **Medium** — лучше интегрировать протоколы напрямую |
| **Mango v4** | `mango-client` | perp/spot/borrows | Высокая (beta) | **Low** — TVL упал после FTX |

### 5. Tax / Accounting / Cost-Basis

| Инструмент | Тип | Что даёт | Открытость | Релевантность |
|---|---|---|---|---|
| **StakeTax (stake.tax)** | OSS Python + Web | CSV staking rewards в формате Koinly/CoinTracker; парсинг rewards по epoch | OSS MIT | **High** — логика SOL staking rewards (`<stakeAddr>.<epoch>`) применима в SnapshotView |
| **solana-staking-csvs** | OSS Haskell CLI | CSV rewards через `getInflationReward` | OSS BSD | **Medium** — паттерн per-epoch rewards |
| **Koinly / CoinTracker** | SaaS | Cost basis (FIFO/LIFO/HIFO) | Freemium | **Low** — конкуренты; но их CSV — стандарт импорта |

### 6. NFT Data

| Инструмент | Тип | Что даёт | Открытость | Релевантность |
|---|---|---|---|---|
| **Metaplex DAS** | RPC | `getAssetsByOwner` — все NFT (+cNFT) | Free через Helius | **High** — расширение на NFT даст portfolio value |
| **Tensor API** | GraphQL + REST | Floor, traits, listings | Freemium | **Medium** — надёжнее Magic Eden для floor prices |
| **Magic Eden API** | REST | Floor, collection stats | Частично публичный | **Medium** — нестабилен, без гарантий |
| **SimpleHash** | REST | NFT metadata, floor | **Закрыт (куплен Phantom)** | **Low** — недоступен |

### 7. Anti-Spam / Address Labeling

| Инструмент | Тип | Что даёт | Открытость | Релевантность |
|---|---|---|---|---|
| **Helius batch-identity** *(уже)* | REST | `.sol`, CEX/protocol labels | в плане | — (текущий) |
| **Flipside `solana.dim_labels`** | SQL dataset | labeled programs/protocols/DEX | Free SQL | **Medium** — разовый dump → обогатить `known-addresses-seed.ts` |
| **Solscan Public Labels** | Web + API | CEX/DEX/scam labels | web free, API платный | **Medium** — нет bulk free |
| **Helius XRAY/Orb** | OSS explorer | human-readable TX labels | OSS MIT | **Medium** — паттерны маппинга программ |

### 8. Staking / Validator Data

| Инструмент | Тип | Что даёт | Открытость | Релевантность |
|---|---|---|---|---|
| **`getInflationReward` RPC** | native | reward per address per epoch | Бесплатен | **High** — нативный путь к истории staking rewards |
| **`getStakeActivation`/`getAccountInfo`** | native | статус stake account, validator | Бесплатен | **High** — частично в `adapters/stake-accounts.ts` |
| **Jito MEV rewards** | RPC + Tip Distribution | MEV tips (вне `getInflationReward`) | on-chain | **Medium** — для jitoSOL/native Jito |
| **Solana Beach / Compass / Staking Rewards** | Web/API | validator APY | нет стабильного per-wallet API | **Low** |

### Топ-рекомендации раунда 1

1. **Jupiter Price API v3** — дополнение к DefiLlama для NULL-цен (мем-токены, длинный хвост). Один endpoint в `adapters/prices.ts`.
2. **`getInflationReward` (native RPC)** — staking rewards как строки `transfers` (`STAKING_REWARD`). StakeTax даёт готовую логику synthetic-ID.
3. **Jupiter Tokens API v2** — symbol/logo/verified fallback, когда DAS пустой.
4. **Sanctum REST API** — один GET покрывает все LST-позиции. Паттерн как у Kamino/Meteora/Jupiter.
5. **Save (Solend) + MarginFi SDK** — lending после Kamino.
6. Позже: Orca Whirlpool, Drift, Flipside dim_labels dump.

**Не брать сейчас:** Birdeye/CoinGecko (избыточны при Jupiter+DefiLlama), Pyth для off-chain, Raydium, Mango, SimpleHash.

---

## Раунд 2 — свободное/OSS: добавить или заменить

> ⚠️ Полноценный self-host Solana-индексера на Hetzner-боксе **невозможен** — Hetzner запрещает крипто-узлы (бан), full validator + Geyser требует bare-metal $800–1200/мес. Стратегия «уйти от Helius» опирается на покупку Yellowstone gRPC-потока у третьей стороны ($49–99/мес) + запуск рядом только своего обработчика.

### Угол А — снижение зависимости от Helius / устойчивость

| # | Инструмент | Тип / лицензия | Что даёт | Заменяет / дополняет | Реалистичность | Релев. |
|---|---|---|---|---|---|---|
| A1 | **deBridge solana-tx-parser** | npm, LGPL-2.1 | IDL-based декодер инструкций + CPI-unfold + логи; System/Token/ATA из коробки | Дополняет `normalize.ts`, частично заменяет Enhanced API parsing | in-process | **High** |
| A2 | **XRAY parsers** (helius-labs) | TS, MIT | Парсеры типов (SWAP/TRANSFER/NFT_SALE) — можно вырвать модуль | Дополняет `unknown-tx-classifier.ts` | портируется | **High** |
| A3 | **Carbon** (sevenlabs) | Rust, MIT | Пайплайн datasource→decoder→processor→Postgres; CLI генерит процессоры из IDL | Долгосрочно заменяет `sync.ts`+`helius.ts`+`normalize.ts` | Rust+Postgres; realtime нужен gRPC | **High** |
| A8 | **Carbon transaction-crawler** | Rust, MIT | Историч. crawl через обычный JSON-RPC **без Geyser** | Заменяет Helius Wallet API pagination (raw, без type-enrichment) | только RPC | **High** |
| A9 | **Fallback RPC-пул** (Ankr/dRPC/Solana Foundation) | public, free | Резерв для `onchain-balances`, `getVoteAccounts`, ATA-sync | Дополняет, убирает single-point-of-failure | только конфиг | **High** |
| A5 | **Yellowstone gRPC** (rpcpool) | Apache 2.0 | Streaming validator data; поток покупается за $49–99/мес | Заменяет Helius как источник (не parsing) | gRPC-подписка | **High** |
| A4 | **Yellowstone Vixen** (rpcpool) | Rust, Apache 2.0 | Typed-парсинг поверх gRPC, парсеры из Codama IDL | Альтернатива Carbon для realtime | Rust + внешний gRPC | Medium |
| A7 | **Metaplex Aura** | Rust, Apache 2.0 | Self-hosted DAS (без Redis/K8s) | Заменяет Helius DAS RPC | нужен Geyser-источник | Medium |
| A6 | **Metaplex digital-asset-rpc-infra** | Rust, **AGPL** | Reference DAS API | Заменяет DAS calls | validator+Redis+K8s — нереально | Low |
| A11 | **Substreams / Pinax** | Apache 2.0 | ×100 backfill | Историч. sync | Firehose платный, overkill | Low |
| A10 | **Photon** (Light Protocol) | Apache 2.0 | Индексер ZK-compressed accounts | только если добавим cNFT | — | Low |

### Угол Б — новые свободные возможности

| # | Инструмент | Тип / лицензия | Что добавляет / заменяет | Релев. |
|---|---|---|---|---|
| B6 | **Koinly Universal CSV** | open spec | Привести export-колонки к Koinly-схеме → прямой импорт в Koinly/CoinTracker/TurboTax. Правка в `snapshot.ts` | **High** |
| B2 | **dTax** | npm, AGPL | FIFO/LIFO/HIFO/Spec-ID/UK pooling, Form 8949 PDF/CSV/TXF, wash-sale, Koinly-совместимость. Чистый TS | **High** |
| B1 | **TradingView Lightweight Charts** | Apache 2.0 | 45 KB vs ~1 MB ECharts; area/line/bar — точное попадание в `HoldingsChart`; Vue-wrapper есть | **High** |
| B11 | **Pyth Hermes** | Apache 2.0 | Бесплатные live-цены (400 мс vs ~5 мин DefiLlama) для current holdings | Medium |
| B7 | **@solana/kit** (anza) | Apache 2.0 | Tree-shakeable замена web3.js v1 для `onchain-balances`, SIWS verify, address-валидации | Medium |
| B13 | **Расширение known-addresses** | curated lists | helius-labs/solana-awesome, SPL labels — пополнить `known-addresses-seed.ts` | Medium |
| B4 | **CryptoTaxTools/crypto-tax-report** | TS, MIT | Простой лот-матчинг без AGPL (если dTax не устроит лицензией) | Medium |
| B10 | **DefiLlama bulk endpoint** | MIT | `/coins/chart/{coins}` batch вместо per-coin — снизить latency | Medium |
| B8/B9 | **gill / solana-kite** | MIT / Apache | High-level хелперы поверх kit — упростить тесты | Low |
| B3/B5 | **RP2 / BittyTax** | Python | Tax-движки, но Python — не наш стек | Low |
| B12 | **CARF/DAC8 XML** | OECD spec | Только если выйдем в CASP-репортинг; OSS-либ пока нет | Low |

### Приоритеты раунда 2

**Быстрые wins (неделя, без новой инфры):**
1. **Koinly CSV export (B6)** — лучшее соотношение ценность/усилие.
2. **deBridge parser (A1)** — fallback-декодер в `normalize.ts` для `type: UNKNOWN`.
3. **Fallback RPC-пул (A9)** — 2–3 резервных URL + retry при 503.
4. **Lightweight Charts (B1)** — опционально, если важен размер бандла.

**Среднесрочно (1–2 мес):**
5. **dTax (B2)** — endpoint `/api/snapshot/:year/tax` с Form 8949 / HIFO.
6. **Carbon + transaction-crawler (A3+A8)** — отдельный sync через бесплатный RPC.

**Долгосрочно (3+ мес, нужна gRPC-подписка):**
7. **Yellowstone gRPC ($49–99/мес) + Carbon realtime** — экономия до **$350–400/мес** vs Helius.
8. **Pyth Hermes (B11)** — live-цены для current holdings.

---

## Источники

Раунд 1: Jupiter API docs, Birdeye pricing, Drift/Save/Orca/Raydium SDK docs, StakeTax, solana-staking-csvs, Vybe, Metaplex DAS, getInflationReward RPC, MarginFi, Flipside, Sanctum, CoinGecko, Shyft, SolPhishHunter (arxiv 2505.04094).

Раунд 2: rpcpool/yellowstone-grpc, yellowstone-vixen, sevenlabs-hq/carbon, debridge-finance/solana-tx-parser-public, metaplex-foundation/{digital-asset-rpc-infrastructure,aura}, helius-labs/xray, Triton One docs, Chainstack marketplace, comparenodes public endpoints, Ankr RPC, dTaxLab/dtax, eprbell/rp2, CryptoTaxTools/crypto-tax-report, TradingView lightweight-charts, gillsdk/gill, anza-xyz/kit, Pinax Firehose, Lightprotocol/photon, Koinly Custom CSV, EU DAC8/CARF, Solana validator HW requirements, Hetzner crypto policy, DefiLlama API docs.
