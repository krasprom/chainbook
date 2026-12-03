# Client-Side Label Encryption (E2EE) Implementation Plan

**Goal:** Opt-in client-side encryption of wallet + contact labels so the server operator/DB owner cannot read them.

**Architecture:** Envelope encryption — a random per-user DEK (AES-256-GCM) encrypts each label; the DEK is wrapped twice (passphrase + recovery-code, both via Argon2id) and only the wrapped copies + ciphertext are stored server-side. Ciphertext is an `enc:v1:` envelope in the existing `label` columns; a `users.labels_encrypted` flag makes the server treat labels as opaque. The DEK lives in the browser (localStorage until logout). Reversible on/off toggle on the Backup tab.

**Tech Stack:** TypeScript (strict, `noUncheckedIndexedAccess`); WebCrypto (`crypto.subtle`) for AES-GCM; `@noble/hashes/argon2` (pure-JS, isomorphic) for Argon2id; Drizzle/Postgres; Vue 3 + Pinia; vitest (happy-dom — WebCrypto confirmed available).

**Spec:** `docs/specs/2026-06-16-label-encryption-design.md`

---

## File Structure

| File | Responsibility |
|---|---|
| `backend/src/db/schema.ts` | Add `users.labels_encrypted` + `userLabelEncryption` table. |
| `backend/src/db/drizzle/0026_label_encryption.sql` | Migration: flag column + new table. |
| `backend/src/services/label-encryption.ts` | **New.** Server-side DB ops: read state, enable (txn), disable (txn), update passphrase wrapper. No crypto — the server is blind. |
| `backend/src/routes/label-encryption.ts` | **New.** Express handlers (zod + JWT) delegating to the service. |
| `backend/src/app.ts` | Register the new route. |
| `frontend/src/lib/label-crypto.ts` | **New.** Isomorphic crypto core: DEK gen, wrap/unwrap (Argon2id+AES-GCM), encrypt/decrypt label, `enc:v1:` envelope, verifier. Pure, no Vue/DOM. |
| `frontend/src/composables/useLabelCrypto.ts` | **New.** Singleton session state: DEK in localStorage, off/locked/unlocked, `displayLabel`, batch decrypt, enable/disable orchestration, `clear()`. |
| `frontend/src/api/labelEncryption.ts` | **New.** Typed client for the 4 endpoints. |
| `frontend/src/components/config/LabelEncryptionBlock.vue` | **New.** The Backup-tab block: toggle, enable/disable modals, recovery-code screen, explanation + FAQ link. |
| `frontend/src/components/config/BackupTab.vue` | Mount `LabelEncryptionBlock`. |
| `frontend/src/components/layout/AppLayout.vue` | Add `useLabelCrypto().clear()` to the on-user-change reset; mount the unlock banner. |
| `frontend/src/components/common/UnlockLabelsBanner.vue` | **New.** Global locked-state banner + unlock modal. |
| Display sites | `WalletMultiSelect`, `AssetSelect`, `TransferRow`, `WalletsTab`, `AddressBookTab`, `ContactDialog`, `DashboardFilterBar` — route label rendering through `displayLabel`; encrypt-before-POST on create/edit. |
| `frontend/src/views/FaqView.vue` | New `#label-encryption` FAQ section. |
| `frontend/package.json` | Add `@noble/hashes` as an explicit dependency. |

---

## Task 1: Schema + migration

**Files:**
- Modify: `backend/src/db/schema.ts`
- Create: `backend/src/db/drizzle/0026_label_encryption.sql`
- Modify: `backend/src/db/drizzle/meta/_journal.json`

- [ ] **Step 1: Add the column + table to schema.ts**

In `backend/src/db/schema.ts`, add `labelsEncrypted` to the `users` table (alongside `emailVerified`/`tokenVersion`):

```typescript
  labelsEncrypted: boolean('labels_encrypted').notNull().default(false),
```

After the `users` table block, add the new table (place it near `authIdentities` since it's user-scoped):

```typescript
export const userLabelEncryption = pgTable('user_label_encryption', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  dekWrappedPass: text('dek_wrapped_pass').notNull(),
  dekWrappedRecovery: text('dek_wrapped_recovery').notNull(),
  kdfSaltPass: text('kdf_salt_pass').notNull(),
  kdfSaltRecovery: text('kdf_salt_recovery').notNull(),
  kdfParams: jsonb('kdf_params').notNull(),
  verifier: text('verifier').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(now),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(now),
});
```

Add type exports near the other `$inferSelect`/`$inferInsert` exports:

```typescript
export type UserLabelEncryption = typeof userLabelEncryption.$inferSelect;
export type NewUserLabelEncryption = typeof userLabelEncryption.$inferInsert;
```

> Check that `boolean`, `jsonb`, `uuid`, `text`, `timestamp`, `now`, `pgTable` are already imported at the top of schema.ts (they are — used elsewhere). If `jsonb` is somehow not imported, add it to the drizzle-orm/pg-core import.

- [ ] **Step 2: Write the migration SQL**

Create `backend/src/db/drizzle/0026_label_encryption.sql`:

```sql
-- Opt-in client-side label encryption (E2EE). The flag tells the server to
-- treat wallets.label / contacts.label as opaque ciphertext; the table holds
-- the per-user wrapped DEK + KDF material. The DEK itself never reaches the
-- server (it's wrapped under the user's passphrase and recovery code).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "labels_encrypted" boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "user_label_encryption" (
  "user_id"              uuid PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "dek_wrapped_pass"     text NOT NULL,
  "dek_wrapped_recovery" text NOT NULL,
  "kdf_salt_pass"        text NOT NULL,
  "kdf_salt_recovery"    text NOT NULL,
  "kdf_params"           jsonb NOT NULL,
  "verifier"             text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "updated_at" timestamptz NOT NULL DEFAULT NOW()
);
```

- [ ] **Step 3: Append to the journal**

In `backend/src/db/drizzle/meta/_journal.json`, add after the `0025_drop_notifications` entry (bump the daily `when` by 86400000 from 0025's value — read the file to get 0025's `when` and add one day):

```json
    { "idx": 26, "version": "7", "when": <0025_when + 86400000>, "tag": "0026_label_encryption", "breakpoints": true }
```
Don't forget the trailing comma on the previous line.

- [ ] **Step 4: Migrate from scratch to verify**

Run (creates a throwaway DB, applies all migrations, confirms the new table + column, drops it):
```bash
PG=/usr/local/opt/postgresql@16/bin
$PG/dropdb --if-exists chainbook_migtest; $PG/createdb -O chainbook chainbook_migtest
$PG/psql -d chainbook_migtest -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"
DATABASE_URL="postgres://chainbook:chainbook@localhost:5432/chainbook_migtest" npx tsx backend/src/db/migrate.ts
$PG/psql "postgres://chainbook:chainbook@localhost:5432/chainbook_migtest" -tAc "SELECT to_regclass('public.user_label_encryption'), (SELECT data_type FROM information_schema.columns WHERE table_name='users' AND column_name='labels_encrypted');"
$PG/dropdb chainbook_migtest
```
Expected: `All migrations applied.` then a row like `user_label_encryption|boolean`.

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck --workspace=backend
git add backend/src/db/schema.ts backend/src/db/drizzle/0026_label_encryption.sql backend/src/db/drizzle/meta/_journal.json
git commit -m "feat(crypto): schema + migration for label encryption"
```

---

## Task 2: Isomorphic crypto core (`label-crypto.ts`)

The heart of the feature. Pure functions, no Vue/DOM — testable directly in vitest. Build it test-first.

**Files:**
- Create: `frontend/src/lib/label-crypto.ts`
- Create: `frontend/src/lib/__tests__/label-crypto.test.ts`
- Modify: `frontend/package.json`

- [ ] **Step 1: Add the dependency**

In `frontend/package.json`, add to `dependencies` (find the version already resolved in the repo with `node -e` against the installed pkg, or use `^1.5.0` and let `npm install` resolve — match the installed major):

```jsonc
    "@noble/hashes": "^1.5.0",
```
Run `npm install` from the repo root to write it into the workspace lockfile.

- [ ] **Step 2: Write the failing tests**

Create `frontend/src/lib/__tests__/label-crypto.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import {
  generateDek, wrapDek, unwrapDek, encryptLabel, decryptLabel,
  makeVerifier, checkVerifier, generateRecoveryCode, ENVELOPE_PREFIX,
} from '../label-crypto';

describe('label-crypto', () => {
  it('encrypts and decrypts a label round-trip', async () => {
    const dek = await generateDek();
    const enc = await encryptLabel('Main wallet', dek);
    expect(enc.startsWith(ENVELOPE_PREFIX)).toBe(true);
    expect(enc).not.toContain('Main wallet');
    expect(await decryptLabel(enc, dek)).toBe('Main wallet');
  });

  it('produces a different ciphertext each time (fresh IV) but same plaintext', async () => {
    const dek = await generateDek();
    const a = await encryptLabel('x', dek);
    const b = await encryptLabel('x', dek);
    expect(a).not.toBe(b);
    expect(await decryptLabel(a, dek)).toBe('x');
    expect(await decryptLabel(b, dek)).toBe('x');
  });

  it('wraps and unwraps the DEK with a passphrase', async () => {
    const dek = await generateDek();
    const { wrapped, salt, params } = await wrapDek(dek, 'correct horse');
    const back = await unwrapDek(wrapped, 'correct horse', salt, params);
    // round-trips an actual label, proving it's the same key
    const enc = await encryptLabel('hi', dek);
    expect(await decryptLabel(enc, back)).toBe('hi');
  });

  it('verifier accepts the right passphrase and rejects the wrong one', async () => {
    const dek = await generateDek();
    const v = await makeVerifier(dek);
    expect(await checkVerifier(v, dek)).toBe(true);
    const other = await generateDek();
    expect(await checkVerifier(v, other)).toBe(false);
  });

  it('the same DEK wrapped under passphrase and recovery code both unwrap to it', async () => {
    const dek = await generateDek();
    const recovery = generateRecoveryCode();
    const wp = await wrapDek(dek, 'pass');
    const wr = await wrapDek(dek, recovery);
    const enc = await encryptLabel('z', dek);
    expect(await decryptLabel(enc, await unwrapDek(wp.wrapped, 'pass', wp.salt, wp.params))).toBe('z');
    expect(await decryptLabel(enc, await unwrapDek(wr.wrapped, recovery, wr.salt, wr.params))).toBe('z');
  });

  it('unwrap with a wrong passphrase throws (GCM auth fails)', async () => {
    const dek = await generateDek();
    const { wrapped, salt, params } = await wrapDek(dek, 'pass');
    await expect(unwrapDek(wrapped, 'WRONG', salt, params)).rejects.toThrow();
  });

  it('generateRecoveryCode is high-entropy and formatted', () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[A-Z0-9-]{20,}$/);
    expect(generateRecoveryCode()).not.toBe(code);
  });
});
```

- [ ] **Step 3: Run to verify it fails**

Run: `npm test --workspace=frontend -- label-crypto`
Expected: FAIL — module `../label-crypto` not found.

- [ ] **Step 4: Implement the crypto core**

Create `frontend/src/lib/label-crypto.ts`:

```typescript
// Isomorphic E2EE core for wallet/contact labels. Pure functions over WebCrypto
// (AES-256-GCM) + Argon2id (@noble/hashes). No Vue/DOM — the server never runs
// or sees any of this; the DEK never leaves the browser.
import { argon2id } from '@noble/hashes/argon2';

export const ENVELOPE_PREFIX = 'enc:v1:';
const IV_BYTES = 12;

// Argon2id params. Conservative interactive defaults; versioned so they can be
// raised later without breaking existing wrapped keys (each wrap stores its own).
export interface KdfParams { algo: 'argon2id'; m: number; t: number; p: number }
const DEFAULT_PARAMS: KdfParams = { algo: 'argon2id', m: 19456, t: 2, p: 1 }; // ~19 MiB, 2 passes

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
function randomBytes(n: number): Uint8Array {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

/** Random 256-bit DEK as an AES-GCM CryptoKey (extractable so it can be wrapped + persisted). */
export async function generateDek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** Import raw 32 bytes as a DEK (used when loading from localStorage / unwrap). */
export async function importDek(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

/** Export the DEK's raw bytes (for localStorage persistence in this threat model). */
export async function exportDek(dek: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('raw', dek));
}

// Derive a 256-bit AES-GCM KEK from a passphrase via Argon2id.
async function deriveKek(passphrase: string, salt: Uint8Array, params: KdfParams): Promise<CryptoKey> {
  const raw = argon2id(enc.encode(passphrase), salt, { m: params.m, t: params.t, p: params.p, dkLen: 32 });
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function aesEncrypt(key: CryptoKey, plaintext: Uint8Array): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0); out.set(ct, iv.length);
  return toB64(out);
}
async function aesDecrypt(key: CryptoKey, b64: string): Promise<Uint8Array> {
  const buf = fromB64(b64);
  const iv = buf.slice(0, IV_BYTES);
  const ct = buf.slice(IV_BYTES);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
}

/** Wrap the DEK under a passphrase-derived KEK. Returns wrapped blob + the salt/params used. */
export async function wrapDek(dek: CryptoKey, passphrase: string, params: KdfParams = DEFAULT_PARAMS): Promise<{ wrapped: string; salt: string; params: KdfParams }> {
  const salt = randomBytes(16);
  const kek = await deriveKek(passphrase, salt, params);
  const wrapped = await aesEncrypt(kek, await exportDek(dek));
  return { wrapped, salt: toB64(salt), params };
}

/** Unwrap the DEK. Throws if the passphrase is wrong (GCM auth tag fails). */
export async function unwrapDek(wrapped: string, passphrase: string, salt: string, params: KdfParams): Promise<CryptoKey> {
  const kek = await deriveKek(passphrase, fromB64(salt), params);
  const raw = await aesDecrypt(kek, wrapped); // throws on wrong key
  return importDek(raw);
}

const VERIFIER_MARKER = 'chainbook-label-verifier-v1';
/** A small known-plaintext token encrypted under the DEK, to validate unlock fast. */
export async function makeVerifier(dek: CryptoKey): Promise<string> {
  return aesEncrypt(dek, enc.encode(VERIFIER_MARKER));
}
export async function checkVerifier(verifier: string, dek: CryptoKey): Promise<boolean> {
  try {
    return dec.decode(await aesDecrypt(dek, verifier)) === VERIFIER_MARKER;
  } catch {
    return false;
  }
}

/** Encrypt a label → `enc:v1:<b64url>`. Empty string stays empty (contacts.label defaults to ''). */
export async function encryptLabel(plaintext: string, dek: CryptoKey): Promise<string> {
  if (plaintext === '') return ''; // preserve the empty-label default; nothing to hide
  return ENVELOPE_PREFIX + await aesEncrypt(dek, enc.encode(plaintext));
}

/** Decrypt an `enc:v1:` envelope. A non-envelope string is returned as-is (already plaintext). */
export async function decryptLabel(value: string, dek: CryptoKey): Promise<string> {
  if (!value.startsWith(ENVELOPE_PREFIX)) return value;
  return dec.decode(await aesDecrypt(dek, value.slice(ENVELOPE_PREFIX.length)));
}

export function isEnvelope(value: string): boolean {
  return value.startsWith(ENVELOPE_PREFIX);
}

/** High-entropy recovery code, e.g. ABCD-EFGH-JKLM-NPQR-STUV (no ambiguous chars). */
export function generateRecoveryCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
  const bytes = randomBytes(20);
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) {
    s += alphabet[bytes[i]! % alphabet.length];
    if (i % 4 === 3 && i < bytes.length - 1) s += '-';
  }
  return s;
}
```

- [ ] **Step 5: Run to verify it passes**

Run: `npm test --workspace=frontend -- label-crypto`
Expected: PASS (7 tests).

- [ ] **Step 6: Typecheck + commit**

```bash
npm run typecheck --workspace=frontend
git add frontend/src/lib/label-crypto.ts frontend/src/lib/__tests__/label-crypto.test.ts frontend/package.json package-lock.json
git commit -m "feat(crypto): isomorphic label-encryption core (AES-GCM + Argon2id)"
```

---

## Task 3: Backend service (`label-encryption.ts`)

Server is blind — it only stores wrapped keys + ciphertext and flips the flag. The crypto inputs are opaque strings.

**Files:**
- Create: `backend/src/services/label-encryption.ts`
- Create: `backend/tests/label-encryption-service.test.ts`

- [ ] **Step 1: Write the failing test**

Create `backend/tests/label-encryption-service.test.ts`. Use the project's real harness: `setupTestDb()` from `./helpers/test-db.js`, the `getDb()` handle, and direct Drizzle inserts/selects (this is exactly how `reports-route.test.ts` seeds — copy that style). The behavioral spec:

```typescript
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, contacts, userLabelEncryption } from '../src/db/schema.js';
import {
  getLabelEncryption, enableLabelEncryption, disableLabelEncryption, updatePassphraseWrapper,
} from '../src/services/label-encryption.js';

const KEYS = {
  wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
  kdfParams: { algo: 'argon2id' as const, m: 19456, t: 2, p: 1 }, verifier: 'vf',
};

let userId = '';
beforeAll(async () => { await setupTestDb(); });
afterEach(async () => {
  // Clean per-test rows so each test is isolated (mirrors the repo's afterEach hygiene).
  const db = getDb();
  await db.delete(userLabelEncryption);
  await db.delete(wallets);
  await db.delete(contacts);
  await db.delete(users);
});

async function seedUser(): Promise<string> {
  const [u] = await getDb().insert(users).values({ email: `u${Math.random()}@e.com`, passwordHash: 'x' }).returning();
  return u!.id;
}
async function seedWallet(uid: string, label: string): Promise<string> {
  const [w] = await getDb().insert(wallets).values({ userId: uid, address: `A${Math.random()}`, label, color: 'slate' }).returning();
  return w!.id;
}
async function seedContact(uid: string, label: string): Promise<string> {
  const [c] = await getDb().insert(contacts).values({ userId: uid, address: `C${Math.random()}`, label }).returning();
  return c!.id;
}
async function walletLabel(id: string): Promise<string> {
  const [w] = await getDb().select({ label: wallets.label }).from(wallets).where(eq(wallets.id, id));
  return w!.label;
}
async function contactLabel(id: string): Promise<string> {
  const [c] = await getDb().select({ label: contacts.label }).from(contacts).where(eq(contacts.id, id));
  return c!.label;
}

describe('label-encryption service', () => {
  it('starts disabled', async () => {
    userId = await seedUser();
    expect((await getLabelEncryption(userId)).enabled).toBe(false);
  });

  it('enable stores keys, flips the flag, and writes ciphertext labels (atomic)', async () => {
    userId = await seedUser();
    const walletId = await seedWallet(userId, 'plain wallet');
    const contactId = await seedContact(userId, 'plain contact');
    await enableLabelEncryption(userId, {
      ...KEYS,
      labels: [
        { type: 'wallet', id: walletId, enc: 'enc:v1:AAAA' },
        { type: 'contact', id: contactId, enc: 'enc:v1:BBBB' },
      ],
    });
    const state = await getLabelEncryption(userId);
    expect(state.enabled).toBe(true);
    expect(state.wrappedPass).toBe('wp');
    expect(state.verifier).toBe('vf');
    expect(await walletLabel(walletId)).toBe('enc:v1:AAAA');
    expect(await contactLabel(contactId)).toBe('enc:v1:BBBB');
  });

  it('GET never returns the DEK (there is none to return)', async () => {
    userId = await seedUser();
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    const state = await getLabelEncryption(userId);
    expect(JSON.stringify(state)).not.toContain('dek');
  });

  it('disable writes plaintext back, clears the flag, deletes keys', async () => {
    userId = await seedUser();
    const walletId = await seedWallet(userId, 'enc:v1:AAAA');
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    await disableLabelEncryption(userId, { labels: [{ type: 'wallet', id: walletId, plaintext: 'plain wallet' }] });
    const state = await getLabelEncryption(userId);
    expect(state.enabled).toBe(false);
    expect(state.wrappedPass).toBeUndefined();
    expect(await walletLabel(walletId)).toBe('plain wallet');
  });

  it('updatePassphraseWrapper changes only the pass wrapper, not the recovery wrapper or flag', async () => {
    userId = await seedUser();
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    await updatePassphraseWrapper(userId, { wrappedPass: 'wp2', saltPass: 'sp2', kdfParams: KEYS.kdfParams, verifier: 'vf2' });
    const state = await getLabelEncryption(userId);
    expect(state.enabled).toBe(true);
    expect(state.wrappedPass).toBe('wp2');
    expect(state.wrappedRecovery).toBe('wr'); // unchanged
    expect(state.verifier).toBe('vf2');
  });
});
```

> Verify the real `setupTestDb` / `afterEach` cleanup idiom against `reports-route.test.ts` (it uses `beforeAll(setupTestDb)` + `afterEach` cleanup). If the repo's tests rely on a shared DB that's reset differently, match that exactly rather than the delete-all `afterEach` above.

- [ ] **Step 2: Run to verify it fails**

Run: `npm test --workspace=backend -- label-encryption-service`
Expected: FAIL — service module not found.

- [ ] **Step 3: Implement the service**

Create `backend/src/services/label-encryption.ts`:

```typescript
// Server-side persistence for client-side label encryption. The server is
// BLIND: it stores wrapped DEKs + KDF material + ciphertext labels and flips
// users.labels_encrypted. It never sees or derives the DEK. All crypto inputs
// are opaque strings produced in the browser.
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { users, wallets, contacts, userLabelEncryption } from '../db/schema.js';

export interface LabelEncryptionState {
  enabled: boolean;
  wrappedPass?: string;
  wrappedRecovery?: string;
  saltPass?: string;
  saltRecovery?: string;
  kdfParams?: unknown;
  verifier?: string;
}

interface KeyMaterial {
  wrappedPass: string; wrappedRecovery: string;
  saltPass: string; saltRecovery: string;
  kdfParams: unknown; verifier: string;
}
interface LabelUpdate { type: 'wallet' | 'contact'; id: string; }
type EncLabel = LabelUpdate & { enc: string };
type PlainLabel = LabelUpdate & { plaintext: string };

export async function getLabelEncryption(userId: string): Promise<LabelEncryptionState> {
  const db = getDb();
  const [u] = await db.select({ enabled: users.labelsEncrypted }).from(users).where(eq(users.id, userId));
  if (!u?.enabled) return { enabled: false };
  const [row] = await db.select().from(userLabelEncryption).where(eq(userLabelEncryption.userId, userId));
  if (!row) return { enabled: false }; // flag set but no keys — treat as disabled (defensive)
  return {
    enabled: true,
    wrappedPass: row.dekWrappedPass,
    wrappedRecovery: row.dekWrappedRecovery,
    saltPass: row.kdfSaltPass,
    saltRecovery: row.kdfSaltRecovery,
    kdfParams: row.kdfParams,
    verifier: row.verifier,
  };
}

export async function enableLabelEncryption(userId: string, payload: KeyMaterial & { labels: EncLabel[] }): Promise<void> {
  const db = getDb();
  await db.transaction(async (tx) => {
    await tx.insert(userLabelEncryption).values({
      userId,
      dekWrappedPass: payload.wrappedPass,
      dekWrappedRecovery: payload.wrappedRecovery,
      kdfSaltPass: payload.saltPass,
      kdfSaltRecovery: payload.saltRecovery,
      kdfParams: payload.kdfParams,
      verifier: payload.verifier,
    });
    await tx.update(users).set({ labelsEncrypted: true }).where(eq(users.id, userId));
    for (const l of payload.labels) {
      if (l.type === 'wallet') {
        await tx.update(wallets).set({ label: l.enc }).where(and(eq(wallets.id, l.id), eq(wallets.userId, userId)));
      } else {
        await tx.update(contacts).set({ label: l.enc }).where(and(eq(contacts.id, l.id), eq(contacts.userId, userId)));
      }
    }
  });
}

export async function disableLabelEncryption(userId: string, payload: { labels: PlainLabel[] }): Promise<void> {
  const db = getDb();
  await db.transaction(async (tx) => {
    for (const l of payload.labels) {
      if (l.type === 'wallet') {
        await tx.update(wallets).set({ label: l.plaintext }).where(and(eq(wallets.id, l.id), eq(wallets.userId, userId)));
      } else {
        await tx.update(contacts).set({ label: l.plaintext }).where(and(eq(contacts.id, l.id), eq(contacts.userId, userId)));
      }
    }
    await tx.update(users).set({ labelsEncrypted: false }).where(eq(users.id, userId));
    await tx.delete(userLabelEncryption).where(eq(userLabelEncryption.userId, userId));
  });
}

export async function updatePassphraseWrapper(userId: string, payload: { wrappedPass: string; saltPass: string; kdfParams: unknown; verifier: string }): Promise<void> {
  const db = getDb();
  await db.update(userLabelEncryption)
    .set({ dekWrappedPass: payload.wrappedPass, kdfSaltPass: payload.saltPass, kdfParams: payload.kdfParams, verifier: payload.verifier, updatedAt: new Date() })
    .where(eq(userLabelEncryption.userId, userId));
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npm test --workspace=backend -- label-encryption-service`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/label-encryption.ts backend/tests/label-encryption-service.test.ts
git commit -m "feat(crypto): backend label-encryption service (blind, transactional)"
```

---

## Task 4: Backend route + registration

**Files:**
- Create: `backend/src/routes/label-encryption.ts`
- Modify: `backend/src/app.ts`
- Create/extend: `backend/tests/label-encryption-route.test.ts`

- [ ] **Step 1: Write the failing route test**

Create `backend/tests/label-encryption-route.test.ts` mirroring `reports-route.test.ts`'s real harness exactly: `beforeAll(async () => { process.env['JWT_SECRET']='test-secret'; await setupTestDb(); app = createApp(); ...seed a user via db.insert(users), mint token via signToken({userId,email}) })`.

```typescript
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

let app: ReturnType<typeof createApp>;
let token = ''; let userId = '';

describe('label-encryption route', () => {
  beforeAll(async () => {
    process.env['JWT_SECRET'] = 'test-secret';
    await setupTestDb();
    app = createApp();
    const [u] = await getDb().insert(users).values({ email: 'enc@example.com', passwordHash: 'x' }).returning();
    userId = u!.id;
    token = signToken({ userId: u!.id, email: u!.email });
  });

  it('GET returns disabled for a fresh user', async () => {
    const res = await request(app).get('/api/label-encryption').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it('enable then GET reflects enabled with wrapped keys but no DEK', async () => {
    const enable = await request(app).post('/api/label-encryption/enable').set('Authorization', `Bearer ${token}`).send({
      wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
      kdfParams: { algo: 'argon2id', m: 19456, t: 2, p: 1 }, verifier: 'vf', labels: [],
    });
    expect(enable.status).toBe(200);
    const res = await request(app).get('/api/label-encryption').set('Authorization', `Bearer ${token}`);
    expect(res.body).toMatchObject({ enabled: true, wrappedPass: 'wp', verifier: 'vf' });
    expect(JSON.stringify(res.body)).not.toContain('"dek"');
  });

  it('rejects an oversized labels payload (hard cap)', async () => {
    const labels = Array.from({ length: 60000 }, (_, i) => ({ type: 'contact', id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, enc: 'enc:v1:x' }));
    const res = await request(app).post('/api/label-encryption/enable').set('Authorization', `Bearer ${token}`).send({
      wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
      kdfParams: {}, verifier: 'vf', labels,
    });
    expect(res.status).toBe(400);
  });

  it('requires auth', async () => {
    const res = await request(app).get('/api/label-encryption');
    expect(res.status).toBe(401);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test --workspace=backend -- label-encryption-route`
Expected: FAIL — route not registered (404), or app import error.

- [ ] **Step 3: Implement the route**

Create `backend/src/routes/label-encryption.ts`:

```typescript
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  getLabelEncryption, enableLabelEncryption, disableLabelEncryption, updatePassphraseWrapper,
} from '../services/label-encryption.js';

const router = Router();

const labelEnc = z.object({ type: z.enum(['wallet', 'contact']), id: z.string().uuid(), enc: z.string().max(8192) });
const labelPlain = z.object({ type: z.enum(['wallet', 'contact']), id: z.string().uuid(), plaintext: z.string().max(2048) });

// Hard caps mirror backup.ts: ≤1000 wallets + ≤50000 contacts. One combined cap
// of 51000 bounds the array regardless of split.
const MAX_LABELS = 51_000;
const keyMaterial = {
  wrappedPass: z.string().max(8192),
  wrappedRecovery: z.string().max(8192),
  saltPass: z.string().max(512),
  saltRecovery: z.string().max(512),
  kdfParams: z.object({ algo: z.literal('argon2id'), m: z.number(), t: z.number(), p: z.number() }),
  verifier: z.string().max(8192),
};
const enableSchema = z.object({ ...keyMaterial, labels: z.array(labelEnc).max(MAX_LABELS) });
const disableSchema = z.object({ labels: z.array(labelPlain).max(MAX_LABELS) });
const passphraseSchema = z.object({ wrappedPass: keyMaterial.wrappedPass, saltPass: keyMaterial.saltPass, kdfParams: keyMaterial.kdfParams, verifier: keyMaterial.verifier });

router.get('/', async (req: Request, res: Response) => {
  res.json(await getLabelEncryption(req.auth!.userId));
});

router.post('/enable', async (req: Request, res: Response) => {
  const parsed = enableSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await enableLabelEncryption(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

router.post('/disable', async (req: Request, res: Response) => {
  const parsed = disableSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await disableLabelEncryption(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

router.post('/passphrase', async (req: Request, res: Response) => {
  const parsed = passphraseSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'invalid_payload' }); return; }
  await updatePassphraseWrapper(req.auth!.userId, parsed.data);
  res.json({ ok: true });
});

export default router;
```

> Verify `req.auth!.userId` matches the shape `middleware/auth.ts` sets (`req.auth = { userId, email }`). It does per docs/context.md.

- [ ] **Step 4: Register in app.ts**

In `backend/src/app.ts`, import and mount alongside the other authed routes (mirror the `backup` registration line):

```typescript
import labelEncryptionRoutes from './routes/label-encryption.js';
```
```typescript
  app.use('/api/label-encryption', authMiddleware, apiLimiter, labelEncryptionRoutes);
```

- [ ] **Step 5: Run to verify it passes**

Run: `npm test --workspace=backend -- label-encryption-route`
Expected: PASS (4 tests).

- [ ] **Step 6: Typecheck + commit**

```bash
npm run typecheck --workspace=backend
git add backend/src/routes/label-encryption.ts backend/src/app.ts backend/tests/label-encryption-route.test.ts
git commit -m "feat(crypto): label-encryption route + registration"
```

---

## Task 5: API client (frontend)

**Files:**
- Create: `frontend/src/api/labelEncryption.ts`

- [ ] **Step 1: Implement the typed client**

Create `frontend/src/api/labelEncryption.ts` (follow the existing `frontend/src/api/client.ts` `api` helper):

```typescript
import { api } from './client';
import type { KdfParams } from '@/lib/label-crypto';

export interface LabelEncryptionState {
  enabled: boolean;
  wrappedPass?: string; wrappedRecovery?: string;
  saltPass?: string; saltRecovery?: string;
  kdfParams?: KdfParams; verifier?: string;
}
export interface EncLabel { type: 'wallet' | 'contact'; id: string; enc: string }
export interface PlainLabel { type: 'wallet' | 'contact'; id: string; plaintext: string }

export interface EnablePayload {
  wrappedPass: string; wrappedRecovery: string; saltPass: string; saltRecovery: string;
  kdfParams: KdfParams; verifier: string; labels: EncLabel[];
}
export interface PassphrasePayload { wrappedPass: string; saltPass: string; kdfParams: KdfParams; verifier: string }

export const labelEncryptionApi = {
  get: () => api.get<LabelEncryptionState>('/api/label-encryption'),
  enable: (p: EnablePayload) => api.post<{ ok: true }>('/api/label-encryption/enable', p),
  disable: (labels: PlainLabel[]) => api.post<{ ok: true }>('/api/label-encryption/disable', { labels }),
  updatePassphrase: (p: PassphrasePayload) => api.post<{ ok: true }>('/api/label-encryption/passphrase', p),
};
```

> `KdfParams` is exported from `label-crypto.ts` (Task 2). Export it there if not already — add `export` to the `interface KdfParams` line in Task 2's file (it is already exported). Verify the `api.get`/`api.post` generic signatures match `client.ts`.

- [ ] **Step 2: Typecheck + commit**

```bash
npm run typecheck --workspace=frontend
git add frontend/src/api/labelEncryption.ts
git commit -m "feat(crypto): typed label-encryption API client"
```

---

## Task 6: Session composable (`useLabelCrypto`)

The singleton that owns DEK session state and the display helper.

**Files:**
- Create: `frontend/src/composables/useLabelCrypto.ts`
- Create: `frontend/src/composables/__tests__/useLabelCrypto.test.ts`

- [ ] **Step 1: Write the failing test**

Create `frontend/src/composables/__tests__/useLabelCrypto.test.ts`. Test the pure-ish parts (state machine + display) by injecting a known DEK; mock `labelEncryptionApi` and `localStorage` (happy-dom provides localStorage).

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useLabelCrypto } from '../useLabelCrypto';
import { generateDek, encryptLabel, exportDek } from '@/lib/label-crypto';

describe('useLabelCrypto', () => {
  beforeEach(() => { localStorage.clear(); useLabelCrypto().clear(); });

  it('off: displayLabel returns the raw label unchanged', () => {
    const lc = useLabelCrypto();
    expect(lc.state.value).toBe('off');
    expect(lc.displayLabel('Main wallet')).toBe('Main wallet');
  });

  it('unlocked: displayLabel decrypts a known ciphertext after priming', async () => {
    const lc = useLabelCrypto();
    const dek = await generateDek();
    const enc = await encryptLabel('Cold storage', dek);
    await lc._setForTest({ userId: 'u1', dek, enabled: true });
    await lc.primeLabels([enc]); // batch-decrypt into the reactive cache
    expect(lc.state.value).toBe('unlocked');
    expect(lc.displayLabel(enc)).toBe('Cold storage');
  });

  it('locked: enabled but no DEK → displayLabel returns a lock placeholder', async () => {
    const lc = useLabelCrypto();
    await lc._setForTest({ userId: 'u1', dek: null, enabled: true });
    expect(lc.state.value).toBe('locked');
    expect(lc.displayLabel('enc:v1:AAAA', '7xKfPq1234567890abcd4f91')).toBe('🔒 7xKf…4f91');
  });

  it('clear() wipes the key from memory and localStorage', async () => {
    const lc = useLabelCrypto();
    const dek = await generateDek();
    await lc._setForTest({ userId: 'u1', dek, enabled: true, persist: true });
    expect(localStorage.getItem('chainbook.labelKey.u1')).not.toBeNull();
    lc.clear();
    expect(localStorage.getItem('chainbook.labelKey.u1')).toBeNull();
    expect(lc.state.value).toBe('off');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test --workspace=frontend -- useLabelCrypto`
Expected: FAIL — composable not found.

- [ ] **Step 3: Implement the composable**

Create `frontend/src/composables/useLabelCrypto.ts`. Module-level singleton (matches the `useWallets`/`useSyncStatus` pattern in the repo).

```typescript
import { ref, shallowRef, computed } from 'vue';
import {
  importDek, exportDek, decryptLabel, encryptLabel, isEnvelope, generateDek,
  wrapDek, unwrapDek, makeVerifier, checkVerifier, generateRecoveryCode, type KdfParams,
} from '@/lib/label-crypto';
import { labelEncryptionApi, type LabelEncryptionState } from '@/api/labelEncryption';

type State = 'off' | 'locked' | 'unlocked';

const keyStorageKey = (userId: string) => `chainbook.labelKey.${userId}`;

// Module-level singleton state (shared across all components, like useWallets).
const state = ref<State>('off');
const dek = shallowRef<CryptoKey | null>(null);
const currentUserId = ref<string | null>(null);
const remote = shallowRef<LabelEncryptionState | null>(null);
// Reactive plaintext cache keyed by ciphertext, filled by primeLabels().
const cache = ref<Map<string, string>>(new Map());

function shortAddr(addr: string): string {
  return addr.length > 8 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

async function persistKey(userId: string, key: CryptoKey): Promise<void> {
  const raw = await exportDek(key);
  let bin = '';
  for (const b of raw) bin += String.fromCharCode(b);
  localStorage.setItem(keyStorageKey(userId), btoa(bin));
}
async function loadKey(userId: string): Promise<CryptoKey | null> {
  const stored = localStorage.getItem(keyStorageKey(userId));
  if (!stored) return null;
  const bin = atob(stored);
  const raw = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) raw[i] = bin.charCodeAt(i);
  return importDek(raw);
}

export function useLabelCrypto() {
  /** Load remote state for a user on app start / user change. Sets off|locked|unlocked. */
  async function init(userId: string): Promise<void> {
    currentUserId.value = userId;
    remote.value = await labelEncryptionApi.get();
    if (!remote.value.enabled) { state.value = 'off'; dek.value = null; return; }
    const key = await loadKey(userId);
    if (key) { dek.value = key; state.value = 'unlocked'; }
    else { dek.value = null; state.value = 'locked'; }
  }

  /** Unlock with passphrase or recovery code → derive DEK, persist, go unlocked. */
  async function unlock(secret: string, which: 'pass' | 'recovery'): Promise<boolean> {
    const r = remote.value;
    if (!r?.enabled || !r.verifier || !r.kdfParams) return false;
    const wrapped = which === 'pass' ? r.wrappedPass! : r.wrappedRecovery!;
    const salt = which === 'pass' ? r.saltPass! : r.saltRecovery!;
    try {
      const key = await unwrapDek(wrapped, secret, salt, r.kdfParams);
      if (!(await checkVerifier(r.verifier, key))) return false;
      dek.value = key;
      await persistKey(currentUserId.value!, key);
      state.value = 'unlocked';
      return true;
    } catch {
      return false;
    }
  }

  /** Batch-decrypt a list of ciphertext labels into the reactive cache. */
  async function primeLabels(values: string[]): Promise<void> {
    if (!dek.value) return;
    const next = new Map(cache.value);
    for (const v of values) {
      if (isEnvelope(v) && !next.has(v)) next.set(v, await decryptLabel(v, dek.value));
    }
    cache.value = next;
  }

  /** Sync display: plaintext for off; cache hit for unlocked; lock+addr for locked. */
  function displayLabel(raw: string, address?: string): string {
    if (state.value === 'off') return raw;
    if (state.value === 'locked') return address ? `🔒 ${shortAddr(address)}` : '🔒 Encrypted';
    if (!isEnvelope(raw)) return raw; // freshly created plaintext (shouldn't happen when on)
    return cache.value.get(raw) ?? '🔒 Encrypted';
  }

  /** Encrypt a plaintext label before POST/PATCH (when on). Returns raw if off. */
  async function encryptForWrite(plaintext: string): Promise<string> {
    if (state.value === 'off' || !dek.value) return plaintext;
    return encryptLabel(plaintext, dek.value);
  }

  /** Adopt a DEK we already hold (the enable flow generated it — no unwrap needed):
   *  persist it and go unlocked. Also refresh remote state so isEnabled is true. */
  async function adoptDek(userId: string, key: CryptoKey): Promise<void> {
    currentUserId.value = userId;
    dek.value = key;
    await persistKey(userId, key);
    remote.value = await labelEncryptionApi.get();
    state.value = 'unlocked';
  }

  function clear(): void {
    if (currentUserId.value) localStorage.removeItem(keyStorageKey(currentUserId.value));
    dek.value = null; state.value = 'off'; remote.value = null;
    currentUserId.value = null; cache.value = new Map();
  }

  // Test seam.
  async function _setForTest(o: { userId: string; dek: CryptoKey | null; enabled: boolean; persist?: boolean }): Promise<void> {
    currentUserId.value = o.userId;
    dek.value = o.dek;
    remote.value = { enabled: o.enabled };
    state.value = !o.enabled ? 'off' : o.dek ? 'unlocked' : 'locked';
    if (o.persist && o.dek) await persistKey(o.userId, o.dek);
  }

  return {
    state: computed(() => state.value),
    isEnabled: computed(() => remote.value?.enabled ?? false),
    init, unlock, adoptDek, primeLabels, displayLabel, encryptForWrite, clear,
    // re-export crypto helpers the enable/disable UI needs:
    generateDek, wrapDek, makeVerifier, generateRecoveryCode, decryptLabel, encryptLabel, exportDek,
    _setForTest,
    _dek: dek, _remote: remote,
  };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npm test --workspace=frontend -- useLabelCrypto`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck --workspace=frontend
git add frontend/src/composables/useLabelCrypto.ts frontend/src/composables/__tests__/useLabelCrypto.test.ts
git commit -m "feat(crypto): useLabelCrypto session composable (off/locked/unlocked)"
```

---

## Task 7: Wire init + reset into AppLayout

**Files:**
- Modify: `frontend/src/components/layout/AppLayout.vue`

- [ ] **Step 1: Read the current reset wiring**

Open `frontend/src/components/layout/AppLayout.vue` and find the `watch` on `auth.user?.id` (the don't-do rule: it already resets `useWallets`, `useSyncStatus`, stores, onboarding flag on user change). You're adding `useLabelCrypto` to that lifecycle.

- [ ] **Step 2: Add init on mount + clear on user change**

In the `<script setup>`:
```typescript
import { useLabelCrypto } from '@/composables/useLabelCrypto';
const labelCrypto = useLabelCrypto();
```
In the existing on-user-change handler (where the other singletons are reset), add **before** re-initializing:
```typescript
labelCrypto.clear();
if (auth.user?.id) await labelCrypto.init(auth.user.id);
```
And on initial mount (where wallets/sync first load), call `if (auth.user?.id) await labelCrypto.init(auth.user.id);` once. Match the existing async/await + watch structure — don't introduce a new pattern.

> If logout is handled in the auth store, `clear()` is already covered by the user-change watch (user → null triggers it). Verify logout flips `auth.user.id` so the watch fires; if logout is a separate path, also call `labelCrypto.clear()` there.

- [ ] **Step 3: Typecheck + manual sanity**

```bash
npm run typecheck --workspace=frontend
```
Expected: PASS. (No unit test here — it's wiring; covered by the integration feel-test in Task 13.)

- [ ] **Step 4: Commit**

```bash
git add frontend/src/components/layout/AppLayout.vue
git commit -m "feat(crypto): init + reset useLabelCrypto on user change in AppLayout"
```

---

## Task 8: Unlock banner + modal

**Files:**
- Create: `frontend/src/components/common/UnlockLabelsBanner.vue`
- Modify: `frontend/src/components/layout/AppLayout.vue` (mount the banner)

- [ ] **Step 1: Implement the banner + unlock modal**

Create `frontend/src/components/common/UnlockLabelsBanner.vue`. Shows only when `state === 'locked'`. A passphrase input + "Use recovery code" toggle; calls `labelCrypto.unlock`. On success it disappears (state flips to unlocked). Follow the repo's existing modal/styling idiom (look at `WalletsTab`'s custom modal or `ContactDialog`). Use design tokens (`--color-*`, `--control-h`), no `font-style: italic`.

```vue
<script setup lang="ts">
import { ref } from 'vue';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
const lc = useLabelCrypto();
const open = ref(false);
const mode = ref<'pass' | 'recovery'>('pass');
const secret = ref('');
const error = ref('');
const busy = ref(false);
async function submit() {
  busy.value = true; error.value = '';
  const ok = await lc.unlock(secret.value, mode.value);
  busy.value = false;
  if (ok) { open.value = false; secret.value = ''; }
  else error.value = mode.value === 'pass' ? 'Wrong passphrase' : 'Wrong recovery code';
}
</script>

<template>
  <div v-if="lc.state.value === 'locked'" class="lock-banner">
    <span class="lb-text">🔒 Labels are encrypted — unlock to see names</span>
    <button class="lb-btn" type="button" @click="open = true">Unlock</button>
  </div>
  <div v-if="open" class="lb-modal-backdrop" @click.self="open = false">
    <div class="lb-modal">
      <h3>Unlock encrypted labels</h3>
      <input
        v-model="secret"
        :type="'password'"
        :placeholder="mode === 'pass' ? 'Label passphrase' : 'Recovery code'"
        @keyup.enter="submit"
      />
      <p v-if="error" class="lb-err">{{ error }}</p>
      <div class="lb-actions">
        <button type="button" class="lb-link" @click="mode = mode === 'pass' ? 'recovery' : 'pass'">
          {{ mode === 'pass' ? 'Use recovery code instead' : 'Use passphrase instead' }}
        </button>
        <button type="button" class="lb-go" :disabled="busy || !secret" @click="submit">Unlock</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lock-banner { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 16px; background: var(--color-surface); border:1px solid var(--color-border); border-radius:10px; font-size:13px; color: var(--color-fg); }
.lb-btn, .lb-go { height: var(--control-h); padding:0 14px; border:1px solid var(--color-accent); border-radius:8px; background: var(--color-accent); color:#fff; font-size:13px; cursor:pointer; }
.lb-modal-backdrop { position:fixed; inset:0; background:rgba(0,0,0,0.4); display:flex; align-items:center; justify-content:center; z-index:50; }
.lb-modal { background: var(--color-bg-elev); border:1px solid var(--color-border); border-radius:12px; padding:20px 22px; width:360px; display:grid; gap:12px; }
.lb-modal h3 { margin:0; font-size:15px; }
.lb-modal input { height: var(--control-h); padding:0 12px; border:1px solid var(--color-border); border-radius:8px; background: var(--color-bg); color: var(--color-fg); font-size:13px; }
.lb-err { margin:0; font-size:12px; color: var(--color-danger); }
.lb-actions { display:flex; align-items:center; justify-content:space-between; }
.lb-link { background:none; border:none; color: var(--color-accent); font-size:12px; cursor:pointer; padding:0; }
</style>
```

- [ ] **Step 2: Mount it in AppLayout**

In `AppLayout.vue` template, render `<UnlockLabelsBanner />` near the top of the content area (above the router-view, so it's visible on every page when locked). Import it in the script.

- [ ] **Step 3: Typecheck + commit**

```bash
npm run typecheck --workspace=frontend
git add frontend/src/components/common/UnlockLabelsBanner.vue frontend/src/components/layout/AppLayout.vue
git commit -m "feat(crypto): global unlock-labels banner + modal"
```

---

## Task 9: Display layer — route all label rendering through displayLabel

**Files (read each, replace direct `wallet.label`/`contact.label` rendering):**
- `frontend/src/components/common/WalletMultiSelect.vue`
- `frontend/src/components/common/AssetSelect.vue`
- `frontend/src/components/transfers/TransferRow.vue`
- `frontend/src/components/config/WalletsTab.vue`
- `frontend/src/components/config/AddressBookTab.vue`
- `frontend/src/components/contacts/ContactDialog.vue`
- `frontend/src/components/dashboard/DashboardFilterBar.vue`

- [ ] **Step 1: Inventory the label-render sites**

Run: `grep -rn "\.label" frontend/src/components --include="*.vue" | grep -v "aria-label\|labelledby\|<label"`
This lists every spot that renders a wallet/contact label. The files above are the expected set; reconcile the grep output against them and note any extra site.

- [ ] **Step 2: Route each through displayLabel + prime on load**

In each component that renders labels: import `useLabelCrypto`, and replace `{{ wallet.label }}` / `{{ contact.label }}` with `{{ lc.displayLabel(wallet.label, wallet.address) }}` (pass the address so the locked placeholder shows `🔒 7xKf…4f91`).

For lists, prime the cache once after data loads. The cleanest place is where wallets/contacts are fetched (`useWallets`, `useContacts` composables). Add to each, after the fetch resolves:
```typescript
import { useLabelCrypto } from '@/composables/useLabelCrypto';
// ... after wallets are loaded:
await useLabelCrypto().primeLabels(wallets.value.map((w) => w.label));
```
and the contacts equivalent. This makes `displayLabel` synchronous everywhere downstream.

> Because `useWallets`/`useSyncStatus`/`useContacts` are module-level singletons that already `reset()` on user change (don't-do rule), and `useLabelCrypto.clear()` is wired into the same lifecycle (Task 7), the cache is consistent per user.

- [ ] **Step 3: Encrypt-before-write on create/edit**

In `WalletsTab.vue` (wallet label edit) and `ContactDialog.vue` (contact create/edit), before the POST/PATCH call, transform the label:
```typescript
const labelToSend = await useLabelCrypto().encryptForWrite(form.label);
```
and send `labelToSend` instead of the raw form value. When encryption is off, `encryptForWrite` returns the plaintext unchanged — no behavior change for non-encrypting users.

- [ ] **Step 4: Typecheck + build (catches template errors)**

```bash
npm run typecheck --workspace=frontend && npm run build --workspace=frontend
```
Expected: both clean.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components
git commit -m "feat(crypto): render labels via displayLabel + encrypt before write"
```

---

## Task 10: Server-side label search gating

**Files:**
- Inspect: `backend/src/routes/transfers.ts`, `backend/src/routes/contacts.ts`, `backend/src/services/dashboard.ts`

- [ ] **Step 1: Find server-side label search/sort**

Run: `grep -rn "label" backend/src/routes backend/src/services | grep -iE "ilike|like|trgm|order by|search|lower\("`
Identify any query that filters or sorts by `wallets.label` / `contacts.label` text. (Auto-categorization and contact-default-category use ADDRESS, not label — leave those.)

- [ ] **Step 2: Decide per site**

For each label-text query found: it cannot match ciphertext. Two acceptable resolutions (pick per site, document inline):
- If it's a user-facing search the client can do instead (e.g. contact label search), leave the SQL as-is — it simply returns no hits for encrypted users, and the client-side filter (over decrypted labels) is the real path when unlocked. Add a one-line comment noting this.
- If a server feature genuinely depends on plaintext labels and would silently misbehave when encrypted (none expected — labels are display-only), guard it: skip the label predicate when the user's `labels_encrypted` is true.

If the grep shows **no** server-side label-text query (likely — labels are display strings, filtering is by address/type/date/category), then there is nothing to change. **Record that finding explicitly** in the commit message so it's a conscious "verified, nothing to gate" rather than a skipped task.

- [ ] **Step 3: Typecheck + commit (even if no code change, commit the note via the test or a comment)**

If a change was made:
```bash
npm run typecheck --workspace=backend && npm test --workspace=backend -- transfers contacts dashboard
git add backend/src
git commit -m "fix(crypto): gate server-side label search when labels are encrypted"
```
If no change was needed, skip the commit and note in Task 13's docs step that label search is client-side-only / address-based and needed no gating.

---

## Task 11: Backup carries encryption keys (lossless restore)

Resolves the spec's open question: include `labels_encrypted` + the `user_label_encryption` row in the backup so a restore keeps decryptability.

**Files:**
- Modify: `backend/src/services/backup.ts`
- Modify: `backend/tests/` (the existing backup test file — extend it)

- [ ] **Step 1: Write the failing test**

Find the existing backup test file (`grep -rln "collectBackup\|BACKUP_VERSION" backend/tests`) and its restore-function name (the import the existing tests use — likely `restoreBackup` or `importBackup` from `services/backup.js`; use whatever the file already imports). Add a test using the SAME seed style the backup test already uses (`getDb().insert(users)…` + `setupTestDb`), and the real `enableLabelEncryption`/`getLabelEncryption` from `services/label-encryption.js`:

```typescript
import { enableLabelEncryption, getLabelEncryption } from '../src/services/label-encryption.js';
// ... inside the existing describe, reusing its seed helper / db handle:

it('backup round-trips label-encryption keys (lossless restore)', async () => {
  const [u] = await getDb().insert(users).values({ email: `le${Math.random()}@e.com`, passwordHash: 'x' }).returning();
  const userId = u!.id;
  await enableLabelEncryption(userId, {
    wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
    kdfParams: { algo: 'argon2id', m: 19456, t: 2, p: 1 }, verifier: 'vf', labels: [],
  });
  const exported = await collectBackup(userId);
  expect(exported.labelEncryption).toMatchObject({ enabled: true, wrappedPass: 'wp', verifier: 'vf' });

  const [fresh] = await getDb().insert(users).values({ email: `fr${Math.random()}@e.com`, passwordHash: 'x' }).returning();
  await restoreBackup(fresh!.id, exported); // use the file's actual restore fn name
  const state = await getLabelEncryption(fresh!.id);
  expect(state.enabled).toBe(true);
  expect(state.wrappedPass).toBe('wp');
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test --workspace=backend -- backup`
Expected: FAIL — `exported.labelEncryption` undefined.

- [ ] **Step 3: Bump backup to v3 and include the keys**

In `backup.ts`: bump `BACKUP_VERSION` to `3`; accept `1|2|3` in the schema's `version` union; add an optional `labelEncryption` block to the schema and to `collectBackup` (select the `user_label_encryption` row + `users.labels_encrypted`), and on import, if present, upsert the `user_label_encryption` row and set the flag. The labels in the backup are already ciphertext (they're whatever is in the `label` columns), so no label transformation is needed.

```typescript
// schema
const labelEncryptionSchema = z.object({
  enabled: z.boolean(),
  wrappedPass: z.string(), wrappedRecovery: z.string(),
  saltPass: z.string(), saltRecovery: z.string(),
  kdfParams: z.object({ algo: z.literal('argon2id'), m: z.number(), t: z.number(), p: z.number() }),
  verifier: z.string(),
}).optional();
// add to backupV1Schema: labelEncryption: labelEncryptionSchema
```
Wire `collectBackup` to populate it from `getLabelEncryption(userId)` (only when enabled), and the restore path to re-insert keys + flag inside the existing restore transaction.

> Keep the existing replace-semantics + hard-caps. The `labelEncryption` block is a single object (no array), no cap needed.

- [ ] **Step 4: Run to verify it passes**

Run: `npm test --workspace=backend -- backup`
Expected: PASS (existing + new).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/backup.ts backend/tests
git commit -m "feat(crypto): backup v3 carries label-encryption keys for lossless restore"
```

---

## Task 12: Backup-tab UI block (enable / disable / recovery code / explanation)

**Files:**
- Create: `frontend/src/components/config/LabelEncryptionBlock.vue`
- Modify: `frontend/src/components/config/BackupTab.vue`

- [ ] **Step 1: Implement the block**

Create `frontend/src/components/config/LabelEncryptionBlock.vue`. Responsibilities:
- Show current state (off / on) from `useLabelCrypto().isEnabled`.
- **Enable flow:** modal to set a passphrase (+ confirm) → `useLabelCrypto().generateDek()` + `generateRecoveryCode()` → `wrapDek(dek, passphrase)` and `wrapDek(dek, recoveryCode)` → `makeVerifier(dek)` → fetch all wallets+contacts, `encryptLabel(label, dek)` each → `labelEncryptionApi.enable({wrappedPass, wrappedRecovery, saltPass, saltRecovery, kdfParams, verifier, labels})` → on success `await useLabelCrypto().adoptDek(userId, dek)` (persists DEK + goes unlocked). Then show the **recovery-code screen** with the load-bearing warning and a required acknowledgement checkbox before it can be dismissed.
- **Disable flow:** confirm modal → (unlock first if locked) → decrypt all labels → `labelEncryptionApi.disable(plainLabels)` → `clear()` + re-init.
- **Change passphrase:** small form → new passphrase → `wrapDek` → `labelEncryptionApi.updatePassphrase`.
- **Explanation copy:** 2–3 sentence intro + the irreversible-loss warning + a `<RouterLink to="/faq#label-encryption">Learn more</RouterLink>`.

To fetch the wallets+contacts to encrypt/decrypt, reuse `useWallets()`/`useContacts()` (already loaded singletons) — read their `.value` lists. Build the `labels` array as `{ type:'wallet', id, enc }` / `{ type:'contact', id, enc }`.

This is a sizeable component; keep the crypto orchestration in small `async function enable()/disable()/changePassphrase()` blocks. If it grows past ~250 lines, split the recovery-code screen into a child component (note it as DONE_WITH_CONCERNS rather than splitting unprompted).

`adoptDek(userId, dek)` is already defined on `useLabelCrypto` (Task 6) — the enable flow uses it instead of `unlock`, since enable holds the freshly-generated DEK and needs no unwrap.

- [ ] **Step 2: Mount in BackupTab**

In `BackupTab.vue`, add `<LabelEncryptionBlock />` (import it) as a new section, consistent with the existing export/import blocks' layout.

- [ ] **Step 3: Typecheck + build**

```bash
npm run typecheck --workspace=frontend && npm run build --workspace=frontend
```
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/components/config/LabelEncryptionBlock.vue frontend/src/components/config/BackupTab.vue frontend/src/composables/useLabelCrypto.ts
git commit -m "feat(crypto): Backup-tab label-encryption block (enable/disable/recovery/explain)"
```

---

## Task 13: FAQ section + final verification + docs

**Files:**
- Modify: `frontend/src/views/FaqView.vue`
- Modify: `TASK_DONE.md`, `docs/business-logic.md`, `docs/journal.md`

- [ ] **Step 1: Add the FAQ section**

In `frontend/src/views/FaqView.vue`, add a new `<article class="block" id="label-encryption">` (before the `.closing` paragraph, like the `#tax-exports` section added earlier). Q/A pairs per the spec's FAQ list: what's encrypted; who can read; how it works (plain language); forgot passphrase / lose both; what's NOT protected (device access); search/sort behavior + locked placeholder; backup stays encrypted. Match the existing FAQ markup/style. The router `scrollBehavior` for `#hash` already exists.

- [ ] **Step 2: Full verification**

```bash
npm run typecheck
npm test --workspace=backend
npm test --workspace=frontend
```
Expected: typecheck clean both workspaces; all backend tests green (was 456 + the new label-encryption service/route/backup tests); all frontend tests green (was 24 + label-crypto + useLabelCrypto). If a pre-existing flaky integration test fails under load, re-run that file in isolation to confirm it's not a regression.

- [ ] **Step 3: Migration-from-scratch sanity (final)**

```bash
PG=/usr/local/opt/postgresql@16/bin
$PG/dropdb --if-exists chainbook_migtest; $PG/createdb -O chainbook chainbook_migtest
$PG/psql -d chainbook_migtest -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"
DATABASE_URL="postgres://chainbook:chainbook@localhost:5432/chainbook_migtest" npx tsx backend/src/db/migrate.ts
$PG/dropdb chainbook_migtest
```
Expected: `All migrations applied.`

- [ ] **Step 4: Docs**

- `TASK_DONE.md`: prepend a 2026-06-16 entry summarizing the feature (E2EE labels, envelope DEK, server-blind, Backup toggle, FAQ).
- `docs/business-logic.md`: short note that wallet/contact labels can be client-side encrypted (opt-in), server stores ciphertext, search/sort move client-side when on.
- `docs/journal.md`: newest-on-top entry — new crypto module + the threat model (server-side only) + why DEK in localStorage is acceptable under it + the lose-both-keys irreversibility.

```bash
git add TASK_DONE.md docs/business-logic.md docs/journal.md frontend/src/views/FaqView.vue
git commit -m "docs(crypto): FAQ label-encryption section + journal/business-logic notes"
```

- [ ] **Step 5: Show what will deploy**

Run: `git log --oneline origin/master..HEAD`
Present the commit list. Do NOT push — wait for the user's explicit "push"/"deploy".
