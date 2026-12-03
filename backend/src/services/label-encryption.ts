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
  if (!row) return { enabled: false };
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
    // One UPDATE per label: sequential for clarity. This is a rare one-shot
    // action (enable once) over a realistic few-hundred labels; the MAX_LABELS
    // cap (51k) bounds the worst case. A bulk CASE/WHEN UPDATE would be the
    // optimization if power-users ever hit thousands.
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
