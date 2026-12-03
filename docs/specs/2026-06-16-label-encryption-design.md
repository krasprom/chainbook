# Client-side label encryption (E2EE) — design

**Date:** 2026-06-16
**Status:** approved (brainstorm), pending implementation plan

## Goal

Give privacy-conscious users an opt-in toggle (on the Backup settings tab) that encrypts their **wallet labels and contact labels** so that the **server operator / database owner cannot read them**. Labels are encrypted client-side, stored as ciphertext in Postgres, and decrypted only in the browser.

## Threat model (decided)

- **In scope:** anyone on the server side — the DB owner (operator), a Postgres dump, the backup file, logs. None of them may see plaintext labels.
- **NOT in scope:** the client device. If an attacker has access to the user's unlocked browser/disk, they already see decrypted labels on screen; we do not defend against that. This is what lets us keep the DEK in `localStorage` (see "Session & key storage").

This single constraint — "the operator cannot read labels" — is the whole point. The crypto exists to keep the server blind; client-side convenience (key in localStorage, no re-prompt on reload) is acceptable because the client is out of the threat model.

## Scope (decided)

- **Encrypted:** `wallets.label`, `contacts.label`.
- **Plaintext (unchanged):** all addresses (`wallets.address`, `contacts.address`, `contact_addresses.address` — public on-chain anyway), amounts, dates, categories, notes, everything else. Addresses stay plaintext so contact↔transfer matching by address keeps working.
- **Reversible:** the toggle is on/off. Enable encrypts all current labels; disable decrypts them back to plaintext.

## Crypto model (envelope encryption)

- **DEK** (Data Encryption Key): random 256-bit key, generated once when the user enables encryption. Encrypts every label with **AES-256-GCM** (fresh 96-bit IV per label). The DEK **never leaves the browser** and is **never sent to the server**.
- **Two KEKs** wrap the same DEK so either can recover it:
  - `passphrase` → **Argon2id** (per-user salt + params) → KEK_pass → `wrap(DEK)`.
  - `recovery-code` (random high-entropy string, shown to the user **once** at enable time) → Argon2id → KEK_rec → `wrap(DEK)`.
- Lose the passphrase → use the recovery-code. Lose both → labels are unrecoverable (honest E2EE; the server cannot help — it never had the DEK).
- **Argon2id via `@noble/hashes/argon2`** (pure-JS, isomorphic — already present transitively in the repo; added as an explicit `frontend` dependency). Memory-hard, the right KDF for password-derived keys, and works identically in the browser and in vitest (node). AES-GCM uses native WebCrypto (`crypto.subtle`), no dependency.
- **`verifier`**: AES-GCM of a known marker string under the DEK. Lets unlock validate "is this passphrase correct?" instantly (decrypt the small marker) instead of trying to decrypt every label and catching errors.

## Ciphertext format & the "server is blind" boundary

- **Envelope string** stored in the `label` column:
  ```
  enc:v1:<base64url( iv(12B) ‖ ciphertext ‖ gcmTag(16B) )>
  ```
  The `enc:v1:` prefix is an unambiguous "this is ciphertext, format v1" marker; the version allows future format/algo migration. Stored in the **same** `label` column (`text NOT NULL` is preserved — the envelope is a non-empty string).
- **`users.labels_encrypted` flag** governs the boundary:
  - `false` → server and UI treat `label` as plaintext (today's behavior, unchanged).
  - `true` → the server **never interprets** `label`: it does not search, sort, or substitute on it — just stores and returns the opaque string. All label semantics (display, search, sort) move to the browser.

### What server-blindness breaks, and how it's handled

- **Server-side label search / filter** (`ILIKE`, the `pg_trgm` GIN indexes added in the 2026-06 audit): cannot match ciphertext. When `labels_encrypted=true`, label search runs **client-side** (decrypt in memory → filter) while unlocked; when locked, label search is unavailable (nothing to search), but address/type/date filters still work. The exact server-side label-search call sites are confirmed during planning (a grep — implementation detail, not design).
- **`identity.ts` is NOT affected.** It resolves *counterparty* addresses to friendly names (Coinbase, Jupiter, `.sol`) as a ledger enrichment — it does **not** write `wallets.label`/`contacts.label`. Our private labels and Helius's public counterparty names are separate concerns.
- **Sorting:** wallet/contact lists sort on the **client** after decryption when encrypted, not via SQL `ORDER BY label`.

## Session & key storage (decided)

- DEK is stored in `localStorage['chainbook.labelKey.<userId>']` as base64 raw bytes. It lives until **explicit logout** (or user switch). It survives reload — the passphrase is prompted only on first unlock on a device/browser and after logout. (Acceptable because the client is out of the threat model.)
- `useLabelCrypto` (Pinia/composable singleton) reads the DEK from localStorage on start. States:
  - `off` — `labels_encrypted=false`, all plaintext.
  - `unlocked` — DEK present → labels decrypt automatically, no re-prompt on reload.
  - `locked` — `labels_encrypted=true` but no DEK (first visit on a new device, or after logout) → show unlock prompt.
- **logout / `auth.user.id` change** → `useLabelCrypto.clear()` wipes the DEK from localStorage + memory. The key is keyed per-userId so it can't leak between accounts in one browser. This is added to the `AppLayout` reset-on-user-change wiring (the same don't-do rule the other singletons follow).
- **Display layer:** raw ciphertext in the stores is never mutated; a `displayLabel(raw)` helper decrypts for display. Decryption is **batched on data load** (after fetching wallets/contacts, run labels through decrypt into a reactive `Map<ciphertext, plaintext>`), so `displayLabel` reads synchronously in templates (WebCrypto AES-GCM is async; templates want sync). When `locked`, `displayLabel` returns a placeholder.

## Enable / disable / change-passphrase flow

A new "Encrypt labels" block on `BackupTab`.

**Enable:**
1. User clicks Enable → modal: set a **passphrase** (+ confirm).
2. Browser: generate random DEK; generate random **recovery-code** (shown once, user must save it); Argon2id both → KEK_pass, KEK_rec → two `wrap(DEK)`; build `verifier`.
3. Browser fetches all current wallets + contacts and encrypts each label locally → `enc:v1:...`.
4. One transactional request: `POST /api/label-encryption/enable` with `{ wrappedPass, wrappedRecovery, saltPass, saltRecovery, kdfParams, verifier, labels: [{type:'wallet'|'contact', id, enc}] }`. Server, in one transaction: inserts the `user_label_encryption` row, sets `users.labels_encrypted=true`, updates every `label` to its ciphertext. The DEK is **not** sent.
5. Browser stores the DEK in localStorage → `unlocked`.

**Disable:**
1. User clicks Disable → if DEK is in memory, no re-entry needed; if `locked`, unlock first (passphrase/recovery).
2. Browser decrypts all labels → `POST /api/label-encryption/disable` with `{ labels: [{type,id,plaintext}] }`. Server, in one transaction: writes plaintext back to `label`, sets `labels_encrypted=false`, deletes the `user_label_encryption` row. (The server trusts the client actually decrypted — it's blind and cannot verify; normal for E2EE.)
3. Browser clears the DEK from localStorage.

**Change passphrase:** unlock → new passphrase → new KEK_pass → new `wrappedPass` → `POST /api/label-encryption/passphrase`. DEK and labels are untouched (only the wrapper changes). Recovery-code can be regenerated the same way.

**Atomicity:** enable/disable touch N labels + the flag + the keys. A half-applied state (some labels encrypted, some not, with `labels_encrypted=true`) would corrupt the UI. So enable/disable is **one server transaction** — all or nothing. Bounded by the same hard-caps as backup (≤1000 wallets, ≤50000 contacts).

## UI display layer & locked state

- **Display points to cover** (every place a label renders today, else `enc:v1:...` leaks): `WalletMultiSelect`, `AssetSelect`, `TransferTable`/`TransferRow` (counterparty contact labels), `WalletsTab`, `AddressBookTab`, `ContactDialog`, `DashboardFilterBar`, header. All route through `displayLabel`.
- **Create / edit a label when encrypted:** the form input works in plaintext (the user types a name), but **before POST/PATCH** the label is encrypted in the browser (`encryptLabel(plaintext)`), so `enc:v1:...` is what reaches the server.
- **Locked placeholder:** `🔒 <truncated address>` (e.g. `🔒 7xKf…4f91`) — show the short address (public anyway) instead of the label, so the user stays oriented before unlocking.
- **Locked UX:** a global unlock banner ("🔒 Labels are encrypted — Unlock to see names" + button). The app stays fully usable (addresses, amounts, charts, type/date filters all work); only labels are placeholders. Click → unlock modal (passphrase, link to recovery-code). After unlock the banner clears and labels appear.

## User-facing explanation (in-UI + FAQ)

Users must understand what is protected, what is not, and the one irreversible failure mode (lose both keys → labels gone). Two surfaces, short in the UI and full in the FAQ.

**In the UI (Backup tab, the "Encrypt labels" block):**
- A 2–3 sentence intro next to the toggle: what it does ("encrypts your wallet & contact names so the server operator can't read them; everything else — addresses, amounts — stays as is"), and the boundary ("protects against the database side, not against someone using your unlocked browser").
- A prominent **warning** at enable time and on the recovery-code screen: *"Save your recovery code. If you lose both your passphrase and recovery code, your labels cannot be recovered — not even by us. We never see your key."* This is the load-bearing sentence; it must be hard to miss (own line, warning-tinted, acknowledged before the recovery code is dismissed).
- A "Learn more" link → the FAQ section (`/faq#label-encryption`, using the router `scrollBehavior` already added for `#tax-exports`).

**In the FAQ (new "Label encryption" section, `id="label-encryption"`):**
Short Q/A pairs in the existing FAQ style, covering:
- *What gets encrypted?* — wallet + contact labels only; addresses/amounts/dates stay readable (addresses are public on-chain anyway).
- *Who can read my labels?* — only you, in your browser, after unlocking. The server stores only ciphertext; the operator/DB owner cannot read them.
- *How does it work?* (plain-language) — a random key encrypts your labels; that key is itself locked by your passphrase and a backup recovery code, using strong password-hashing (Argon2id). The key never leaves your browser.
- *What if I forget my passphrase?* — use the recovery code. *What if I lose both?* — the labels are unrecoverable; this is the trade-off of real end-to-end encryption.
- *What is NOT protected?* — anyone with access to your unlocked device/browser can see decrypted labels; this isn't malware/XSS protection. Addresses and amounts are never encrypted.
- *Does it slow things down / break search?* — labels are searched and sorted in your browser while unlocked; until you unlock on a new device, labels show as `🔒 <address>`.
- *Does my backup stay encrypted?* — yes; an encrypted account's backup contains only ciphertext.

Copy tone matches the existing FAQ: honest, points at the exact button, no marketing. Includes a "not a security audit / best-effort" honesty note consistent with the rest of the app.

## Schema (migration `0026_label_encryption`)

```sql
ALTER TABLE users ADD COLUMN labels_encrypted boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS user_label_encryption (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  dek_wrapped_pass     text NOT NULL,
  dek_wrapped_recovery text NOT NULL,
  kdf_salt_pass        text NOT NULL,
  kdf_salt_recovery    text NOT NULL,
  kdf_params           jsonb NOT NULL,
  verifier             text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
```
`wallets.label` / `contacts.label` — no schema change (the envelope fits the existing `text NOT NULL`).

## API (`routes/label-encryption.ts`, new)

All behind `authMiddleware` + `apiLimiter`.

- `GET /api/label-encryption` → `{ enabled, wrappedPass?, wrappedRecovery?, saltPass?, saltRecovery?, kdfParams?, verifier? }`. The frontend fetches this on start to learn the state and get the material to unlock. **No DEK** (the server doesn't have one).
- `POST /api/label-encryption/enable` → `{ wrappedPass, wrappedRecovery, saltPass, saltRecovery, kdfParams, verifier, labels:[{type,id,enc}] }`. Transaction: insert keys + `labels_encrypted=true` + update all labels. Zod + hard-caps.
- `POST /api/label-encryption/disable` → `{ labels:[{type,id,plaintext}] }`. Transaction: write plaintext + `labels_encrypted=false` + delete keys.
- `POST /api/label-encryption/passphrase` → `{ wrappedPass, saltPass, kdfParams, verifier }`. Re-wrap only; labels untouched.

**Validator border:** the label validators in `routes/wallets.ts` / `routes/contacts.ts` accept `enc:v1:...` as an ordinary `z.string()` — no special logic needed. The server does **not** verify that a submitted label is actually ciphertext when `labels_encrypted=true` — it's blind and trusts the client to encrypt before POST/PATCH (the same trust model as disable). The client is responsible for never sending plaintext while encryption is on. The only server-side thing to find and gate behind `labels_encrypted=true` is any `ILIKE` label search (confirmed in planning).

## Backup interaction

- No change to `backup.ts` — ciphertext travels as `z.string()`. A bonus: an encrypted user's backup automatically contains only ciphertext.
- **Open question for the plan:** whether to bundle `labels_encrypted` + the `user_label_encryption` row into the backup, so a restore onto a fresh account keeps the ability to decrypt. Without it, labels are unreadable after restore until the keys are carried over manually. Resolve during planning (likely: include them — restore should be lossless).

## Testing

- **Crypto unit (frontend):** encrypt→decrypt round-trip; wrong passphrase → verifier fails; recovery-code opens the same DEK; enable→disable→enable idempotency.
- **Backend:** enable transaction is atomic (inject an error mid-way → rollback, neither flag nor labels change); disable reverses it; hard-caps reject oversized payloads; `GET` never returns a raw DEK (there is none).
- **Integration:** an enabled user's `GET /api/wallets` returns ciphertext; the server never logs/matches plaintext.
- **UI:** `displayLabel` for off / locked / unlocked; locked shows lock+address; creating a contact while encrypted encrypts before POST.
- **Explanation surfaces:** the enable flow requires acknowledging the "lose both keys → labels gone" warning before the recovery code can be dismissed; the Backup block renders the intro + FAQ link; the FAQ renders the `#label-encryption` section and the router scrolls to it.

## Out of scope (YAGNI)

- Encrypting anything beyond the two label fields (notes, categories, addresses).
- Defending against client-device compromise (XSS exfiltration, hostile local access) — explicitly out of the threat model.
- Multi-device key sync beyond "re-enter passphrase once per device" (the DEK material to unlock is on the server, wrapped; any device can unlock with the passphrase or recovery-code).
- Per-label or selective encryption (it's all-labels or none).
