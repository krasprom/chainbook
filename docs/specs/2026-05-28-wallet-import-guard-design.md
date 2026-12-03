# Wallet Import Guard — Design

**Date:** 2026-05-28
**Status:** Approved
**Author:** brainstormed with Leonid

## Problem

Chainbook позиционируется как личная бухгалтерия. Сейчас юзер может добавить **любой** Solana-кошелёк — в том числе validator vote-аккаунты, validator identity-аккаунты, HFT/MM-боты. Для таких адресов:

- Sync захлёбывается — `SYNC_MAX_PAGES=50` (5000 tx) у активного бота покрывает считанные часы, ledger обрывается на середине, дрифт огромный.
- Реконструкция баланса бесполезна — anchor работает, но история «прыгает».
- Helius-кредиты тратятся впустую — пользователь не получит useful ledger.
- DefiLlama price-fetch'и для тысяч tx замусоривают `price_history`.

Решение — preflight-guard, который не даёт добавить такие кошельки.

## Goals

- Запретить (hard block, без override) импорт кошельков, которые:
  - являются validator vote- или identity-аккаунтами;
  - имеют слишком высокую плотность транзакций (HFT-боты, MM, активные арбитражёры).
- Дать пользователю понятное error-сообщение с указанием причины.
- Не ломать UX добавления нормальных кошельков (latency overhead < 500 мс).

## Non-Goals

- Retroactive проверка уже добавленных кошельков (drift detector уже сигналит).
- Override / «force add anyway».
- Background re-check кошельков, которые «стали» HFT после добавления.
- Validator name resolution (показывать «Helius Validator» вместо address) — nice-to-have, скипаем.
- Поддержка других сетей помимо Solana (chainbook сейчас Solana-only).

## Detection Rules

### Rule A — Validator accounts (fast path)

Источник: Solana RPC `getVoteAccounts` (current + delinquent). Endpoint живёт на `HELIUS_RPC_URL`, который у нас уже сконфигурирован.

Извлекаем два set'а:
- `voteAccounts` — все `votePubkey` из `current[] + delinquent[]`
- `identityAccounts` — все `nodePubkey` из `current[] + delinquent[]`

Если кандидат-адрес в `voteAccounts` → reason = `validator_vote`.
Если в `identityAccounts` → reason = `validator_identity`.

Кэшируется **process-wide** на `VALIDATOR_CACHE_TTL_MS = 3_600_000` (1 час). При cache miss один HTTP-вызов, в RAM ~1500 строк × 2 set'а — ничтожно.

### Rule B — Density heuristic (slow path)

Если адрес не отловлен Rule A, делаем `getSignaturesForAddress(address, { limit: 1000 })` через тот же RPC.

- Если вернулось `< 1000` сигнатур → pass. Слишком молодой / неактивный кошелёк, чтобы судить по плотности.
- Если вернулось ровно 1000 сигнатур, берём `first.blockTime` и `last.blockTime` (первая сигнатура — самая свежая, последняя — самая старая в окне). Если span (first − last) `< DENSITY_MAX_SPAN_SECONDS = 21_600` (6 часов) → reason = `high_frequency`, `details: { txCount: 1000, spanSeconds }`.
- Иначе pass.

Threshold обоснован: 1000 tx / 6 h ≈ 167 tx/h ≈ 2.8 tx/min. Активный DeFi-юзер (даже с 50 swap'ами/день) под порог не подпадает. Bot/validator подпадает.

### Fail mode

Любая RPC-ошибка (timeout, HTTP 5xx, JSON-RPC error) на шаге A или B → throw. В роуте → HTTP 503 `wallet_check_unavailable`. Юзер видит «try again in a minute».

Обоснование fail-closed: если RPC down — sync всё равно не пойдёт, пусть лучше юзер увидит честную ошибку сразу, чем «synced 0 transfers».

## Architecture

### Backend

Новый файл — `backend/src/services/wallet-import-guard.ts`:

```ts
export type EligibilityResult =
  | { ok: true }
  | { ok: false;
      reason: 'validator_vote' | 'validator_identity' | 'high_frequency';
      details?: { txCount?: number; spanSeconds?: number };
    };

export async function checkWalletEligibility(address: string): Promise<EligibilityResult>;
```

Внутри:
- Module-level cache валидаторов (`validatorCache: { fetchedAt, voteAccounts, identityAccounts } | null`).
- RPC-вызовы через `fetch` к `HELIUS_RPC_URL` (env). Никакого `@solana/web3.js` — он уже есть в проде, но для двух вызовов overhead ненужен.
- Константы (`DENSITY_SIG_LIMIT = 1000`, `DENSITY_MAX_SPAN_SECONDS = 21_600`, `VALIDATOR_CACHE_TTL_MS = 3_600_000`) — module-level. Без env. Когда понадобится крутить — добавим.

Правка — `backend/src/routes/wallets.ts`, в `POST /` после Zod parse и проверки дубликата, **перед** INSERT:

```ts
let eligibility: EligibilityResult;
try {
  eligibility = await checkWalletEligibility(body.address);
} catch (err) {
  console.error('Wallet eligibility check failed:', err);
  res.status(503).json({ error: 'wallet_check_unavailable' });
  return;
}
if (!eligibility.ok) {
  res.status(422).json({
    error: 'wallet_ineligible',
    reason: eligibility.reason,
    details: eligibility.details,
  });
  return;
}
// ... existing INSERT logic
```

Никаких изменений в `sync.ts`, `sync-queue.ts`, `helius.ts`, БД — guard живёт строго на уровне route.

### Frontend

Правки в трёх местах:

1. **`frontend/src/composables/useWallets.ts`** — `create()` должен пробросить typed Error при 422/503. Текущий код только ловит 409. Меняем catch так, чтобы 422 → `WalletIneligibleError({ reason, details })`, 503 → `WalletCheckUnavailableError()`.

2. **`frontend/src/components/onboarding/OnboardingWizard.vue`** — место где юзер первым добавляет кошелёк. Catch новые ошибки, рендерим inline message под input'ом.

3. **`frontend/src/components/config/WalletsTab.vue`** — Add Wallet form для existing-юзеров. Тот же error-handling.

Тексты сообщений:

| reason | Message |
| --- | --- |
| `validator_vote` | "This address is a validator vote account. These produce hundreds of transactions per epoch and aren't meaningful in a personal ledger." |
| `validator_identity` | "This address is a validator identity account. Use your stake-account address instead if you want to track delegated SOL." |
| `high_frequency` | "This wallet had {txCount} transactions in the last {humanizedSpan}. Chainbook is designed for personal accounting, not high-frequency trading wallets." |
| `wallet_check_unavailable` | "Couldn't verify wallet right now (network issue). Try again in a minute." |

Humanization для `spanSeconds`: `< 3600` → `Nmin`, иначе → `Nh Mmin`.

## HTTP Contract

**Success (existing):** `201 Created` + wallet JSON.

**Duplicate (existing):** `409 Conflict` `{ "error": "Wallet already added" }`.

**Ineligible (new):**
```json
HTTP 422
{
  "error": "wallet_ineligible",
  "reason": "high_frequency" | "validator_vote" | "validator_identity",
  "details": { "txCount": 1000, "spanSeconds": 9420 }   // optional, only for high_frequency
}
```

**Check failed (new):**
```json
HTTP 503
{ "error": "wallet_check_unavailable" }
```

## Testing

`backend/tests/wallet-import-guard.test.ts` (new):
- Density: `< 1000 sigs` → ok.
- Density: `1000 sigs`, span 1 h → reject `high_frequency` with correct `spanSeconds`.
- Density: `1000 sigs`, span 12 h → ok.
- Validator: address в `voteAccounts` → reject `validator_vote`.
- Validator: address в `identityAccounts` (но не в vote) → reject `validator_identity`.
- Cache: второй вызов внутри TTL не дёргает RPC `getVoteAccounts`.
- RPC fail (mocked fetch throws) → throws (для route-теста проверим, что превращается в 503).

`backend/tests/routes-wallets.test.ts` (или новый):
- POST /api/wallets с замоканным guard → 422 + правильный body при reject.
- POST /api/wallets с throwing guard → 503.
- POST /api/wallets с ok-guard → 201 (как сейчас).

## Risks & Open Questions

- **False-positive на edge-юзеров.** 167 tx/h — приемлемо для bot'а, но если у нас появится клиент-арбитражёр, который захочет именно chainbook, он не сможет добавить. Закладываем явно: в out-of-scope override'а нет, конфигурируемые threshold'ы — future work.
- **Латентность.** При cache miss валидаторов: ~150-300 мс. Density check: ~100-200 мс. Худший случай (cold cache + 1000 sigs) — ~500 мс. Приемлемо: пользователь ждёт sync дольше.
- **Helius credits.** `getVoteAccounts` — 1 credit/час. `getSignaturesForAddress(limit=1000)` — 1 credit/add. Незаметно.
- **Cache invalidation на restart.** Не страшно: validator set меняется медленно (валидаторы появляются/исчезают раз в эпоху ~2 дня), а кэш per-process один час — refresh случается раньше, чем кошелёк добавляется второй раз тем же пользователем.

## Out of Scope (явно)

- Retroactive scan существующих кошельков.
- UI override / `?force=true` query.
- Background re-check на «стал HFT после добавления».
- Конфигурируемые threshold'ы через env.
- Validator name resolution (Helius / Jito / etc.).
- Поддержка других цепочек.
