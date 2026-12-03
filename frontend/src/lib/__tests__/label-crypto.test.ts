import { describe, it, expect } from 'vitest';
import {
  generateDek, wrapDek, unwrapDek, encryptLabel, decryptLabel,
  makeVerifier, checkVerifier, generateRecoveryCode, ENVELOPE_PREFIX,
  clampKdfParams, passphraseError,
} from '../label-crypto';

describe('passphraseError (CRYPTO-004 — reject weak passphrases at enable/change)', () => {
  it('requires a passphrase', () => {
    expect(passphraseError('', '')).toBe('Enter a passphrase.');
  });
  it('enforces a minimum length', () => {
    expect(passphraseError('short', 'short')).toMatch(/at least/i);
  });
  it('requires the confirmation to match', () => {
    expect(passphraseError('correct horse battery', 'different')).toMatch(/match/i);
  });
  it('accepts a strong, matching passphrase', () => {
    expect(passphraseError('correct horse battery', 'correct horse battery')).toBeNull();
  });
});

describe('clampKdfParams (CRYPTO-002 — untrusted KDF params can OOM the tab on unlock)', () => {
  it('passes sane default params through unchanged', () => {
    expect(clampKdfParams({ algo: 'argon2id', m: 19456, t: 2, p: 1 })).toEqual({ m: 19456, t: 2, p: 1 });
  });
  it('clamps an absurd memory cost (server/DB-supplied) that would allocate GBs', () => {
    expect(clampKdfParams({ algo: 'argon2id', m: 4_000_000, t: 2, p: 1 }).m).toBe(262144);
  });
  it('floors garbage/negative/zero to safe minimums', () => {
    const r = clampKdfParams({ algo: 'argon2id', m: -1, t: 0, p: 0 } as unknown as import('../label-crypto').KdfParams);
    expect(r.m).toBeGreaterThanOrEqual(8);
    expect(r.t).toBe(1);
    expect(r.p).toBe(1);
  });
});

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
