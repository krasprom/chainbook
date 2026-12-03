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

beforeAll(async () => { await setupTestDb(); });
afterEach(async () => {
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
    const userId = await seedUser();
    expect((await getLabelEncryption(userId)).enabled).toBe(false);
  });

  it('enable stores keys, flips the flag, and writes ciphertext labels (atomic)', async () => {
    const userId = await seedUser();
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
    const userId = await seedUser();
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    const state = await getLabelEncryption(userId);
    expect(JSON.stringify(state)).not.toContain('dek');
  });

  it('disable writes plaintext back, clears the flag, deletes keys', async () => {
    const userId = await seedUser();
    const walletId = await seedWallet(userId, 'enc:v1:AAAA');
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    await disableLabelEncryption(userId, { labels: [{ type: 'wallet', id: walletId, plaintext: 'plain wallet' }] });
    const state = await getLabelEncryption(userId);
    expect(state.enabled).toBe(false);
    expect(state.wrappedPass).toBeUndefined();
    expect(await walletLabel(walletId)).toBe('plain wallet');
  });

  it('updatePassphraseWrapper changes only the pass wrapper, not the recovery wrapper or flag', async () => {
    const userId = await seedUser();
    await enableLabelEncryption(userId, { ...KEYS, labels: [] });
    await updatePassphraseWrapper(userId, { wrappedPass: 'wp2', saltPass: 'sp2', kdfParams: KEYS.kdfParams, verifier: 'vf2' });
    const state = await getLabelEncryption(userId);
    expect(state.enabled).toBe(true);
    expect(state.wrappedPass).toBe('wp2');
    expect(state.wrappedRecovery).toBe('wr');
    expect(state.verifier).toBe('vf2');
  });
});
