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

export function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
// The byte helpers allocate over an explicit `new ArrayBuffer(n)` so the result
// is `Uint8Array<ArrayBuffer>`, which WebCrypto's `BufferSource` accepts under
// TS 5.9 + @types/node 22 (a plain `Uint8Array` is `<ArrayBufferLike>` and is
// rejected at the crypto.subtle boundary).
export function fromB64(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const a = new Uint8Array(new ArrayBuffer(n));
  crypto.getRandomValues(a);
  return a;
}

/** Random 256-bit DEK as an AES-GCM CryptoKey (extractable so it can be wrapped + persisted). */
export async function generateDek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** Import raw 32 bytes as a DEK (used when loading from localStorage / unwrap). */
export async function importDek(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

/** Export the DEK's raw bytes (for localStorage persistence in this threat model). */
export async function exportDek(dek: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.exportKey('raw', dek));
}

// Derive a 256-bit AES-GCM KEK from a passphrase via Argon2id.
// KDF params ride in the server record, so a hostile server / DB writer could set
// m to gigabytes and OOM the victim's tab on every unlock. Clamp to sane Argon2
// bounds before deriving. Identity for the params we ever write (19456/2/1), so
// legit unlocks are unaffected; a genuinely tampered record fails the GCM tag
// on unwrap anyway. (CRYPTO-002)
// The DEK is only as strong as the weakest wrapping passphrase, and the wrapped
// blob is offline-brute-forceable by whoever holds the DB. Reject empty, too-short,
// or mismatched passphrases at enable/change time. (CRYPTO-004)
export const MIN_PASSPHRASE_LENGTH = 10;
export function passphraseError(pass1: string, pass2: string): string | null {
  if (!pass1) return 'Enter a passphrase.';
  if (pass1.length < MIN_PASSPHRASE_LENGTH) {
    return `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  }
  if (pass1 !== pass2) return 'Passphrases do not match.';
  return null;
}

export function clampKdfParams(params: KdfParams): { m: number; t: number; p: number } {
  const clamp = (v: number, lo: number, hi: number): number => {
    const n = Math.floor(v);
    if (!Number.isFinite(n)) return lo;
    return Math.min(Math.max(n, lo), hi);
  };
  return { m: clamp(params.m, 8, 262144), t: clamp(params.t, 1, 10), p: clamp(params.p, 1, 4) };
}

async function deriveKek(passphrase: string, salt: Uint8Array, params: KdfParams): Promise<CryptoKey> {
  const { m, t, p } = clampKdfParams(params);
  const out = argon2id(enc.encode(passphrase), salt, { m, t, p, dkLen: 32 });
  // Copy into an ArrayBuffer-backed view so it satisfies WebCrypto's BufferSource.
  const raw = new Uint8Array(new ArrayBuffer(out.length));
  raw.set(out);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function aesEncrypt(key: CryptoKey, plaintext: BufferSource): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0); out.set(ct, iv.length);
  return toB64(out);
}
async function aesDecrypt(key: CryptoKey, b64: string): Promise<Uint8Array<ArrayBuffer>> {
  const buf = fromB64(b64);
  const iv = buf.slice(0, IV_BYTES);
  const ct = buf.slice(IV_BYTES);
  // crypto.subtle.decrypt returns a fresh ArrayBuffer, so the view is already
  // ArrayBuffer-backed — no explicit copy needed here (unlike deriveKek, which
  // wraps a noble-hashes Uint8Array<ArrayBufferLike>).
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
}

/** Wrap the DEK under a passphrase-derived KEK. Returns wrapped blob + the salt/params used. */
export async function wrapDek(dek: CryptoKey, passphrase: string, params: KdfParams = DEFAULT_PARAMS): Promise<{ wrapped: string; salt: string; params: KdfParams }> {
  const salt = randomBytes(16); // 128-bit salt, fresh per wrap (passphrase and recovery get distinct salts)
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
  // 32-char alphabet (no I/O/0/1) → 5 bits/char × 20 chars = 100 bits entropy.
  // 256 % 32 === 0, so `byte % 32` has zero modulo bias (each index ← exactly 8 bytes).
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(20);
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) {
    s += alphabet[bytes[i]! % alphabet.length];
    if (i % 4 === 3 && i < bytes.length - 1) s += '-';
  }
  return s;
}
