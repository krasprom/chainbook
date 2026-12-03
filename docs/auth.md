# Auth

Поддерживается 4 источника identity: email + password, Google, GitHub, Solana wallet. Все они приводят к JWT, а в БД к строке в `auth_identities`.

> Apple Sign-In был реализован, но отключён (см. journal — требовал платного Apple Developer Account, не оправдало затрат). CHECK-constraint в `auth_identities.provider` всё ещё допускает значение `'apple'` для совместимости со старой схемой, но ни код, ни UI его не используют.

## Схема

```sql
auth_identities (
  id          uuid PK,
  user_id     uuid → users.id ON DELETE CASCADE,
  provider    text  CHECK IN ('email','google','wallet','github','apple'),
  subject     text  -- провайдер-специфичный stable id
  metadata    jsonb -- picture URL, login и т. п.
  created_at  timestamptz,
  UNIQUE (provider, subject)
)
```

Один `users` → много `auth_identities`. Зарегистрировался по email → залогинился через Google → линкнули по совпадению email → один и тот же user, два identity.

## Email + password

`POST /api/auth/register` с `{ email, password, name }`. Хэш — argon2id (новые), backwards compat с bcrypt (`$2…`) для старых аккаунтов.

`POST /api/auth/login` — `verifyPassword` распознаёт префикс хэша.

`subject` = email. После register создаётся identity row `('email', email)`.

## Google

`GET /api/auth/providers` сообщает `google: true`, если `GOOGLE_CLIENT_ID` задан.

Frontend (Google Identity Services SDK) рендерит кнопку, на success callback'е получает `id_token`, шлёт `POST /api/auth/google`. Backend проверяет токен через `google-auth-library` (`audience = GOOGLE_CLIENT_ID`).

`subject` = Google `sub` (stable across email changes).

## GitHub

Standard authorization-code flow:

```
[Browser] /login
   │ click "Continue with GitHub"
   ▼
[Browser] window.location = /api/auth/github/start
   │
   ▼
[Backend]  → 302 → https://github.com/login/oauth/authorize?
                       client_id=…&redirect_uri=…&scope=read:user user:email&state=<nonce>:<redirect>
   │
[GitHub OAuth UI]
   │ user approves
   ▼
[Backend] GET /api/auth/github/callback?code=…&state=…
   │ exchange code → access_token
   │ GET /user + /user/emails (verified primary email)
   │ findOrCreateUser({ provider:'github', subject: github.id, email })
   │ ensureDefaults(user.id)
   ▼
[Backend]  → 302 → ${FRONTEND_URL}/auth/oauth-return#token=…&user=…&next=/transfers
   │
[Browser] OAuthReturnView парсит fragment, adoptSession, replace(next)
```

`subject` = GitHub numeric user id (stable, не login).

State-nonce живёт 10 минут в in-memory map (`githubStateCookies`). На multi-instance деплое (когда мы перейдём) понадобится Redis или signed-cookies.

## Solana wallet (SIWS-style)

```
[Browser] click "Connect Solana wallet"
   │
   ▼
listSolanaWallets() → window.solana / window.backpack / window.solflare
   │
   ▼
POST /api/auth/wallet/challenge { address }
   │
[Backend] issueWalletChallenge — генерирует nonce, кладёт в in-memory map (TTL 5 min),
          возвращает { nonce, message }
   │
[Browser] wallet.signMessage(message)
   │
   ▼
POST /api/auth/wallet/verify { address, signature }
   │
[Backend] tweetnacl.sign.detached.verify(message, signature, address)
   │  challenges.delete(address)
   │  findOrCreateUser({ provider:'wallet', subject: address,
   │                     email: `${addr.toLowerCase()}@wallet.chainbook.local` })
   │
   ▼ { token, user }
```

`email` для wallet'а — placeholder (`@wallet.chainbook.local`). Это позволяет хранить wallet-only пользователей без UNIQUE-конфликта по email и без отдельной колонки.

`subject` = base58-адрес.

## Линковка identity'ов к существующему user'у

`findOrCreateUser` в `services/auth-providers.ts`:
1. Если `(provider, subject)` уже есть → возвращает того же user.
2. Иначе ищет `users.email == opts.email` → линкует identity к нему. Это автоматический мердж: зашёл по email раньше, теперь зашёл через Google с тем же адресом — один и тот же аккаунт.
3. Иначе создаёт нового user'a с `password_hash = NULL` (passwordless).

Email из Apple/wallet (`@wallet.chainbook.local`) с шагом 2 не пересечётся с реальными email'ами — это by design.

## JWT

`middleware/auth.ts` подписывает HS256 c `JWT_SECRET`, payload `{ userId, email }`. Frontend кладёт в `localStorage` под ключом `chainbook.token`. Срок жизни: дефолт `jsonwebtoken` (без явного `expiresIn`) — нужно будет ограничить, см. backlog.

## Безопасность

- **Origin'ы:** `cors({ origin: FRONTEND_URL, credentials: true })`. В прод выставить точный домен.
- **Frontend получает токен:** Google / wallet — JSON; GitHub — URL fragment (не уходит в Referer / access-логи).
- **In-memory state:** `githubStateCookies`, `challenges` (wallet). Для multi-instance деплоя (#future) — вынести в Redis.
- **Категории-стор reset на смену юзера:** `useCategoriesStore.reset()` вызывается из `AppLayout` watcher'a `auth.user.id` — кэш не утекает между сессиями. Категории сами по себе живут в Postgres за `user_id`.

## Заметки UI и формата

LoginView сейчас открывает SolanaWalletPicker как **primary** affordance (Solana аудитория сканирует «Connect Wallet» первой); email/password — fallback ниже разделителя «or with email».

Solana wallet placeholder email хранится с оригинальным base58-регистром адреса (case-sensitive). Старые lowercase-аккаунты мигрируются in-place при следующем wallet-логине; identity lookup идёт по `(provider, subject)`, не по email — изменение формата email безопасно для существующих юзеров.
