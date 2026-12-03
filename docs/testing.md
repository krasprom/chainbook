# Тесты

## Запуск

```bash
# ── из корня репо ────────────────────────────────────────────────
npm test                            # все workspace-тесты (backend + frontend)
npm run typecheck                   # строгий tsc по обоим workspace'ам

# ── backend ──────────────────────────────────────────────────────
npm test --workspace=backend                               # весь backend
npm test --workspace=backend -- tests/normalize.test.ts    # один файл
npm test --workspace=backend -- -t "poison"                # по имени теста (подстрока)
cd backend && npm run test:watch                           # watch-режим

# ── frontend ─────────────────────────────────────────────────────
npm test --workspace=frontend
npm test --workspace=frontend -- src/lib/__tests__/chart-tooltip.test.ts
```

### Live-тесты по реальным данным (нужен `HELIUS_API_KEY`)

Часть тестов ходит в реальную цепочку и **скипается**, если `HELIUS_API_KEY` не задан.
Ключ уже лежит в `backend/.env` — dotenv подхватывает его сам, отдельно экспортировать не нужно.
В CI ключа нет, поэтому там они автоматически пропускаются.

```bash
npm test --workspace=backend -- tests/defi-live.test.ts   # Kamino-позиции + SOL-стейк по durable-кошелькам
npm test --workspace=backend -- tests/live.test.ts        # Helius Enhanced + нормалайзер end-to-end
LIVE_VALIDATORS=1 npm test --workspace=backend -- tests/live.test.ts -t validator   # + validator module (8-14 MB Trillium download)
```

Эти тесты грузят реальный Kamino-SDK (~120 МБ, лениво) и делают RPC-запросы — медленнее (~10 с),
но проверяют настоящий end-to-end путь, который юнит-тесты адаптеров мокают. Ассертятся **устойчивые
инварианты** (≥1 корректная позиция/стейк, конечный net USD), а не плавающие точные суммы.

## Структура (backend)

| Файл | Что покрывает |
|------|--------------|
| `tests/schema.test.ts` | TS-типы ↔ реальные Helius ответы (фикстуры в `examples/`). |
| `tests/normalize.test.ts` | Нормалайзер на конкретных signatures (включая SWAP, vesting, INITIALIZE_ACCOUNT). |
| `tests/normalize-golden-txs.test.ts` | **Golden**: 5 реальных tx из `examples/` → точные ожидаемые legs (direction/mint/amount/amountRaw/counterparty). Старые tx неизменны, поэтому детерминированно. |
| `tests/normalize-poison-decimals.test.ts` | Нормалайзер устойчив к враждебным on-chain значениям (decimals=200, кривые BigInt) — не роняет синк. |
| `tests/defi-live.test.ts` | **Live** (нужен `HELIUS_API_KEY`): durable-кошельки — Kamino-позиции (`929uD14J…`), SOL-стейк (`4NTDrdJb…`). |
| `tests/symbols.test.ts` | Извлечение mint'ов и кэш symbols. |
| `tests/auth-providers.test.ts` | Google id_token verification, wallet challenge/verify. |
| `tests/integration.test.ts` | End-to-end через supertest + PGlite (in-memory Postgres). |
| `tests/config.test.ts` | Дефолты rules / category trees. |
| `tests/live.test.ts` | Реальные запросы к Helius (опциональные). Validator-блок (inflation 1054, Trillium 1050, ClaimStatus) дополнительно требует `LIVE_VALIDATORS=1`. |

PGlite вместо реального Postgres в integration: `@electric-sql/pglite` запускает Postgres-WASM в процессе, чистая БД на каждый тест.

## Golden / live тесты по реальным данным

Две стратегии, обе можно расширять:

1. **Immutable-tx golden** (`normalize-golden-txs.test.ts`) — берём конкретные исторические транзакции из закоммиченного `examples/api-transaction.json` (старые tx не меняются) и пинним точные ожидаемые legs. Ground truth выводится из сырых `nativeTransfers`/`tokenTransfers`, **не** из нормалайзера, — это настоящий regression-lock. **Добавить кейс:** дописать в массив `CASES` объект `{ sigPrefix, desc, legs: [...] }` с известными атрибутами.

2. **Live durable-state** (`defi-live.test.ts`, гейт на `HELIUS_API_KEY`) — кошельки с постоянным on-chain состоянием, гоняют реальный SDK-путь:
   - `929uD14JKyFEtkkKMpYtW1FiMfXtXouG3itkfgcWCQD4` — всегда есть позиции Kamino.
   - `4NTDrdJbsx5LFfpQkRGPKGGF3hwSejgKMF4TaKQsWGbe` — всегда есть делегированный SOL-стейк.

   Ассертим устойчивые инварианты (≥1 позиция/стейк), а не точные суммы. **Пробел:** Meteora / Jupiter пока без live-покрытия — нужен durable-кошелёк с такой позицией.

## Подробности по schema.test.ts (7 тестов)
Validates that real Helius response shapes match our TS types.

- `api-transfer.json` — has `data + pagination`, every entry has все поля, `amount ≈ amountRaw / 10^decimals` (tol 5%).
- `api-transaction.json` — top-level fields, `accountData` структура, **инвариант** `Σ nativeBalanceChange == -fee`.

### `tests/normalize.test.ts` (11 тестов)
Юнит-тесты нормалайзера на конкретных signatures из образца.

| Сигнатура (prefix) | Тип | Что проверяем |
|--------------------|-----|---------------|
| `4NZWyvwEVpvAgjBSkeHp` | TRANSFER (SOL) | sender видит 1 OUT, receiver — 1 IN; counterparty корректен |
| `5J6fzq2hfnp5qq88tyGy` | TRANSFER (SPL) | receiver видит 1 IN с правильным mint+decimals |
| `5MfnjJgZfZ4d5MNRM4k4CT8RLUCqmsMFnzhRWdBR` | INITIALIZE_ACCOUNT | leg mode эмитит SOL OUT + synthesized SPL OUT; netted mode даёт `2074080` (с поправкой на fee) |
| `ACYMi2vD5nbBdMnxoFtA` | CREATE_VESTING_ESCROW (Jupiter Lock) | leg mode → 2 token OUT + многоногий SOL OUT; **netted mode даёт `'in'` (документирует quirk)** |
| `45FAdFtXPhVu54nEPMQZ` | WITHDRAW (Streamflow) | receiver видит 1 SPL IN |

Плюс: bulk-тест на 100 tx (нет exceptions, всё валидное), unrelated wallet даёт `[]`, failed tx даёт `[]`.

### `tests/live.test.ts` (3 теста, требует `HELIUS_API_KEY`)
- Wallet API возвращает page для `BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT`.
- Enhanced API возвращает 10 распарсенных tx.
- **Cross-check**: нормалайзер по Enhanced API даёт те же `amountRaw` для SOL, что и Wallet API напрямую (для overlapping signatures).

## Как добавить fixture

1. Найти signature в `examples/api-transaction.json`:
   ```bash
   python3 -c "import json; t=json.load(open('examples/api-transaction.json'));
   print([(x['signature'][:25], x['type'], x['source']) for x in t if x['type']=='SWAP'])"
   ```
2. Добавить тест в `tests/normalize.test.ts`:
   ```ts
   it('SWAP (XXX): wallet sees 1 OUT + 1 IN of different mints', () => {
     const tx = findBySig('XXX_PREFIX');
     const rows = normalizeTransaction(tx, { wallet: tx.feePayer });
     // ...assertions
   });
   ```

## Как обновить образцы JSON

Если хочется свежий срез с другого кошелька:
```bash
WALLET=YourWalletPubkey
KEY=$(grep HELIUS_API_KEY backend/.env | cut -d= -f2)
curl -s "https://api.helius.xyz/v1/wallet/$WALLET/transfers?limit=100" \
  -H "X-Api-Key: $KEY" > examples/api-transfer.json
curl -s "https://api-mainnet.helius-rpc.com/v0/addresses/$WALLET/transactions?limit=100&api-key=$KEY" \
  > examples/api-transaction.json
```

После этого запустить `npm test` — schema-тесты обнаружат неожиданные структуры; нормалайзер-тесты могут сломаться, если signatures изменились (в них захардкожены конкретные prefix'ы).

## CI

Нет (пока). Если добавлять — `npm test && npm run typecheck`. Live-тесты лучше отделить (требуют secret).
