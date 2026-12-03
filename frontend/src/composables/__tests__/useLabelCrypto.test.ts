import { describe, it, expect, beforeEach } from 'vitest';
import { useLabelCrypto, onLabelsUnlocked } from '../useLabelCrypto';
import { generateDek, encryptLabel, wrapDek, makeVerifier } from '@/lib/label-crypto';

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
    await lc.primeLabels([enc]);
    expect(lc.state.value).toBe('unlocked');
    expect(lc.displayLabel(enc)).toBe('Cold storage');
  });

  it('locked: enabled but no DEK → displayLabel returns a lock placeholder', async () => {
    const lc = useLabelCrypto();
    await lc._setForTest({ userId: 'u1', dek: null, enabled: true });
    expect(lc.state.value).toBe('locked');
    expect(lc.displayLabel('enc:v1:AAAA', '7xKfPq1234567890abcd4f91')).toBe('🔒 7xKf…4f91');
  });

  it('currentDek()/decryptCurrent() expose the live DEK for disable + passphrase flows', async () => {
    const lc = useLabelCrypto();
    // off: no key, decryptCurrent is a pass-through (the disable flow unlocks first)
    expect(lc.currentDek()).toBeNull();
    expect(await lc.decryptCurrent('enc:v1:whatever')).toBe('enc:v1:whatever');

    const dek = await generateDek();
    const enc = await encryptLabel('Treasury', dek);
    await lc._setForTest({ userId: 'u1', dek, enabled: true });
    expect(lc.currentDek()).toBe(dek);
    expect(await lc.decryptCurrent(enc)).toBe('Treasury');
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

  // Regression: login-then-Unlock left wallet/contact labels stuck at
  // "🔒 Encrypted" because unlock() flipped state→unlocked but never re-primed
  // the cache for labels already loaded while locked (primeLabels was a no-op
  // with dek=null). unlock() must fire onLabelsUnlocked so the label stores
  // re-prime. (Reloading the page worked because fetchAll re-primed with a key.)
  it('unlock() fires onLabelsUnlocked so loaded labels can be re-primed', async () => {
    const lc = useLabelCrypto();
    const dek = await generateDek();
    // Build real wrapped key material + verifier, as the server would store it.
    const wp = await wrapDek(dek, 'passphrase-1');
    const verifier = await makeVerifier(dek);
    // Simulate init() having reached the locked state: enabled remote, no DEK.
    lc._remote.value = {
      enabled: true,
      wrappedPass: wp.wrapped, wrappedRecovery: wp.wrapped,
      saltPass: wp.salt, saltRecovery: wp.salt,
      kdfParams: wp.params, verifier,
    };
    lc._dek.value = null;

    let fired = 0;
    const off = onLabelsUnlocked(() => { fired += 1; });

    const ok = await lc.unlock('passphrase-1', 'pass');
    expect(ok).toBe(true);
    expect(lc.state.value).toBe('unlocked');
    expect(fired).toBe(1); // the label stores re-prime on this

    // unsubscribe works (no accumulation across re-mounts of factory composables)
    off();
    await lc.unlock('passphrase-1', 'pass');
    expect(fired).toBe(1);
  });

  it('onLabelsUnlocked re-prime makes a label loaded-while-locked decrypt after unlock', async () => {
    const lc = useLabelCrypto();
    const dek = await generateDek();
    const enc = await encryptLabel('Main wallet', dek);
    const wp = await wrapDek(dek, 'pw');
    const verifier = await makeVerifier(dek);

    // Loaded while locked: a real consumer would prime here, but with dek=null
    // it's a no-op — exactly the bug. displayLabel can't resolve it yet.
    lc._remote.value = {
      enabled: true, wrappedPass: wp.wrapped, wrappedRecovery: wp.wrapped,
      saltPass: wp.salt, saltRecovery: wp.salt, kdfParams: wp.params, verifier,
    };
    lc._dek.value = null;
    await lc.primeLabels([enc]); // no-op (no key)

    // A consumer (useWallets/useContacts) re-primes on unlock:
    onLabelsUnlocked(() => { void lc.primeLabels([enc]); });
    await lc.unlock('pw', 'pass');
    // give the async re-prime a tick to land in the reactive cache
    await new Promise((r) => setTimeout(r, 0));
    expect(lc.displayLabel(enc)).toBe('Main wallet');
  });
});
