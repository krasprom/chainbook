# Chainbook — техническая документация

Это технический и бизнес-логический справочник по Chainbook. Для функционального описания продукта смотри корневой `README.md`. Для перспективы и фаз — `SPEC.md`.

## Структура

| Файл | Тема |
|------|------|
| [`architecture.md`](architecture.md) | Общая архитектура: backend (Express + Drizzle + Postgres), frontend (Vue 3 + Pinia), потоки данных от Helius до UI |
| [`business-logic.md`](business-logic.md) | Бизнес-правила: классификация tx (с UNKNOWN→BRIDGE/TRANSFER), SWAP-коллапс + SWAP IN/OUT, SOL/wSOL, anti-spoofing, dust spray, system-rent, block-list, notes, categories (per-row + filter, sentinel `__none__`), notifications, USD-pricing, filter persistence |
| [`auth.md`](auth.md) | Идентификация: email+password, Google, GitHub, Solana wallet; `auth_identities` и линковка (Apple был — снят) |
| [`helius.md`](helius.md) | Шпаргалка по Helius API: эндпоинты, auth, schema, обнаруженные quirks |
| [`testing.md`](testing.md) | Тесты: vitest, fixtures в `examples/`, как добавлять кейсы |

## Конвенция обновления

После каждого значимого изменения **бизнес-логики, схемы БД, контрактов API или DevOps** соответствующий документ дописывается в том же PR.

Если документ становится неактуальным или дублирует код — лучше удалить его, чем оставлять стоящим. Источник истины — код, документация — карта местности.
