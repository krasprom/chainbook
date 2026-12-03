# Helius API — шпаргалка

## Эндпоинты

| Endpoint | URL | Auth | Назначение |
|----------|-----|------|-----------|
| **Wallet API: Get Transfers** | `GET https://api.helius.xyz/v1/wallet/{wallet}/transfers` | `X-Api-Key` header **или** `?api-key=` query | Готовый список нормализованных трансферов с pagination cursor |
| **Enhanced API: Get Transactions by Address** | `GET https://api-mainnet.helius-rpc.com/v0/addresses/{address}/transactions` | **Только** `?api-key=` query | Распарсенные транзакции с `accountData`, `events.swap`, `instructions` |

Документация: <https://www.helius.dev/docs/api-reference/wallet-api/transfers> и <https://www.helius.dev/docs/api-reference/enhanced-transactions/gettransactionsbyaddress>.

## Параметры

### Wallet API
- `limit`: 1–100, default 50
- `cursor`: string, из `pagination.nextCursor` предыдущего ответа

### Enhanced API
- `limit`: 1–100
- `before-signature` / `after-signature`: для cursor-style пагинации
- `commitment`: `finalized` (default) | `confirmed`
- `token-accounts`: `none` (default) | `balanceChanged` | `all`
- `sort-order`: `desc` (default) | `asc`
- `gt-slot` / `gte-slot` / `lt-slot` / `lte-slot`
- `gt-time` / `gte-time` / `lt-time` / `lte-time`
- `type`: TransactionType (700+ значений: `TRANSFER`, `SWAP`, `NFT_SALE`, ...)
- `source`: TransactionSource (`JUPITER`, `RAYDIUM`, `MAGIC_EDEN`, ...)

## Response shape (краткое)

```ts
// Wallet API
{ data: WalletTransfer[], pagination: { hasMore, nextCursor } }

// Enhanced API
EnhancedTransaction[]  // с полями: signature, fee, feePayer, type, source,
                       //          nativeTransfers, tokenTransfers, accountData,
                       //          events.swap, instructions, ...
```

Полные TS-определения — `src/types.ts`, синхронизированы с официальным OpenAPI.

## Обнаруженные quirks

### 1. Разный auth на двух эндпоинтах
Wallet API ест header `X-Api-Key`, Enhanced API возвращает 401 на header — нужно `?api-key=` в query. Учтено в `src/helius.ts` через `authMode`.

### 2. SOL mint marker
Wallet API использует **43-символьный** `So11111111111111111111111111111111111111111` (заканчивается на `1`), а не канонический wSOL mint `So11111111111111111111111111111111111111112` (заканчивается на `2`). Хранится как `SOL_MINT_NORMALIZED` в `src/types.ts`.

### 3. `amount` округляется для display
У токенов с малым числом decimals наблюдалось расхождение `amount` vs `amountRaw / 10^decimals` до **1.3%** (пример: `J1toso1u...` decimals=0, `amount=9.12, amountRaw="9"`). **Канонический источник — `amountRaw`.** В тестах используется tolerance ≥ 5%.

### 4. `accountData` netting **врёт** для vesting/escrow программ ⚠️
Воспроизведено на `CREATE_VESTING_ESCROW` (Jupiter Lock, sig `ACYMi2vD...`):
- Top-level `tokenTransfers`: кошелёк `EnNzWkoa...` отправляет 569B токенов BPBP в escrow (2 leg-а: 500B + 69B OUT).
- `accountData[].tokenBalanceChanges`: для того же `userAccount=EnNzWkoa...` приходит **+431,000,000,000,000,000 raw** (с decimals=6 это +431B human) — **net IN**.

Причина: Helius трактует владельца escrow PDA как «кошелёк-владелец позиции» (логично для UX «ваш баланс в Jupiter Lock = X»), но это ломает наивное netting.

**Применимо к:** Jupiter Lock, Streamflow Timelock, видимо и другие vesting/escrow.

**Решение:** дефолтный `mode: 'leg'` использует top-level transfers и не трогает netting. Используй `mode: 'netted'` только для свопов.

### 5. Сумма `nativeBalanceChange` = `-fee`
Инвариант: `Σ tx.accountData[].nativeBalanceChange === -tx.fee` (fee burns без destination в accountData). Используется как guard в `tests/schema.test.ts`.

### 6. `INITIALIZE_ACCOUNT` прячет token-движение
ATA init + funding **не попадает** в top-level `tokenTransfers`, только в `accountData.tokenBalanceChanges` (с парой `+amount` / `-amount` для разных `userAccount`). Нормалайзер синтезирует hidden leg через `synthesizeHiddenTokenTransfers` в `src/normalize.ts`.

### 7. Пустые `events`
В нашем срезе из 100 tx ни одна не имела populated `events.swap` — поэтому фолбэк-логика для свопов на основе events не реализована. Если понадобится — расширить `normalizeTransaction`.

## Reference data

- **Тестовый кошелёк** (live tests): `BNSr4AFTFwzkZgvpZQvspCfb3h36iUhKbDMuyXDV8kFT` — взят из Solscan-ссылки пользователя.
- **API key:** хранится в `backend/.env` (НЕ коммитить).
- **Образцы JSON:** `examples/api-transfer.json` (91 строка), `examples/api-transaction.json` (100 транзакций) — всё ещё используются schema/normalize/symbols тестами.

## Дополнительные внешние сервисы

| Назначение | Endpoint | Где использован |
|------------|----------|-----------------|
| **DAS RPC** (метаданные токенов: symbol/decimals) | `POST https://mainnet.helius-rpc.com/?api-key=…` (Helius Asset API) | `backend/src/adapters/symbols.ts`. Кэш в таблице `token_metadata`, разовый promotion при первом контакте с mint'ом. |
| **DefiLlama prices** | `GET https://coins.llama.fi/prices/historical/{ts}/{coins}` | `backend/src/adapters/prices.ts`. Батчевые запросы по mint × округлённый блок-тайм (5-минутный bucket). USD-цена кладётся в `transfers.price_usd`. |
