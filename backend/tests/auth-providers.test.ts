/**
 * Unit-level tests for the auth provider helpers (Google + Wallet).
 * Verifiers are stubbed; DB is pg-mem.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import {
  issueWalletChallenge,
  loginWithGoogle,
  loginWithWallet,
  AccountLinkRequiredError,
} from '../src/services/auth-providers.js';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../src/db/db.js';
import { authIdentities } from '../src/db/schema.js';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
});

describe('loginWithGoogle (stubbed verifier)', () => {
  it('creates a new user on first sign-in and links a google identity', async () => {
    const profile = {
      sub: 'google-sub-001',
      email: 'first@example.com',
      name: 'Alice',
      picture: undefined,
      emailVerified: true,
    };
    const { token, user } = await loginWithGoogle('fake-token', async () => profile);
    expect(token).toBeTruthy();
    expect(user.email).toBe(profile.email);

    const [ident] = await getDb()
      .select({ provider: authIdentities.provider, subject: authIdentities.subject })
      .from(authIdentities)
      .where(eq(authIdentities.userId, user.id));
    expect(ident?.provider).toBe('google');
    expect(ident?.subject).toBe('google-sub-001');
  });

  it('reuses the existing user for the same google sub', async () => {
    const profile = {
      sub: 'google-sub-002',
      email: 'returning@example.com',
      name: 'Bob',
      picture: undefined,
      emailVerified: true,
    };
    const a = await loginWithGoogle('t1', async () => profile);
    const b = await loginWithGoogle('t2', async () => profile);
    expect(b.user.id).toBe(a.user.id);
  });

  it('rejects unverified google emails', async () => {
    await expect(
      loginWithGoogle('x', async () => ({
        sub: 'unv',
        email: 'spam@example.com',
        name: '',
        picture: undefined,
        emailVerified: false,
      })),
    ).rejects.toThrow(/not verified/);
  });

  it('does NOT auto-link Google into an UNVERIFIED email+password account (anti pre-hijack)', async () => {
    // An attacker pre-registers the victim's email via email+password (which
    // never proves ownership). The victim's later Google login must NOT merge
    // into that account. Post-AUTH-002 it no longer silently mints a duplicate
    // either — it throws AccountLinkRequiredError; the victim (who can't confirm
    // the attacker's password) uses the "separate account" path to get a fresh,
    // isolated account.
    const app = createApp();
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'victim@example.com', password: 'secret123', name: 'Attacker' });
    expect(reg.status).toBe(201);
    const attackerUserId = reg.body.user.id as string;

    let linkToken = '';
    await expect(
      loginWithGoogle('t', async () => ({
        sub: 'google-sub-003',
        email: 'victim@example.com',
        name: 'Victim',
        picture: undefined,
        emailVerified: true,
      })),
    ).rejects.toSatisfy((e: unknown) => {
      if (e instanceof AccountLinkRequiredError) { linkToken = e.linkToken; return true; }
      return false;
    });

    // Victim takes the separate-account path → a distinct account, no takeover.
    const res = await request(app).post('/api/auth/link').send({ linkToken, separate: true }).expect(200);
    expect(res.body.user.id).not.toBe(attackerUserId);

    const attackerIdents = await getDb()
      .select()
      .from(authIdentities)
      .where(eq(authIdentities.userId, attackerUserId));
    // Attacker account still has only its own email identity (no google leaked in)
    expect(attackerIdents).toHaveLength(1);
    expect(attackerIdents[0]?.provider).toBe('email');
    void and; // keep import non-pruned
  });

  it('DOES auto-link Google into a VERIFIED account with the same email', async () => {
    // First Google login creates a verified account; a second provider with the
    // same verified email links into it (legitimate multi-provider account).
    const first = await loginWithGoogle('t1', async () => ({
      sub: 'google-sub-verified-A',
      email: 'multi@example.com',
      name: 'Multi',
      picture: undefined,
      emailVerified: true,
    }));
    // Simulate a different Google sub but same verified email (e.g. re-consented
    // app) — should reuse the same account, not fork a new one.
    const second = await loginWithGoogle('t2', async () => ({
      sub: 'google-sub-verified-B',
      email: 'multi@example.com',
      name: 'Multi',
      picture: undefined,
      emailVerified: true,
    }));
    expect(second.user.id).toBe(first.user.id);
  });
});

describe('loginWithWallet (real ed25519)', () => {
  const verify = (m: Uint8Array, s: Uint8Array, p: Uint8Array) =>
    nacl.sign.detached.verify(m, s, p);
  const decode = (s: string) => bs58.decode(s);

  it('verifies a valid signature and creates a wallet-only user', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const challenge = issueWalletChallenge(address);
    const sig = nacl.sign.detached(
      new TextEncoder().encode(challenge.message),
      kp.secretKey,
    );
    const { token, user } = await loginWithWallet(
      address,
      bs58.encode(sig),
      verify,
      decode,
    );
    expect(token).toBeTruthy();
    expect(user.passwordHash).toBeNull();
    expect(user.email.endsWith('@wallet.chainbook.local')).toBe(true);
    // Base58 is case-sensitive — the synthetic email must preserve the
    // original address casing so the UI can recover the real pubkey from it.
    expect(user.email).toBe(`${address}@wallet.chainbook.local`);
  });

  it('rejects a tampered signature', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    issueWalletChallenge(address);

    // Sign a *different* message
    const wrongMessage = new TextEncoder().encode('not the real challenge');
    const sig = nacl.sign.detached(wrongMessage, kp.secretKey);
    await expect(
      loginWithWallet(address, bs58.encode(sig), verify, decode),
    ).rejects.toThrow(/Signature verification failed/);
  });

  it('rejects when no challenge was issued', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const sig = nacl.sign.detached(new TextEncoder().encode('anything'), kp.secretKey);
    await expect(
      loginWithWallet(address, bs58.encode(sig), verify, decode),
    ).rejects.toThrow(/No active challenge/);
  });

  it('challenge is single-use: replaying fails', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const challenge = issueWalletChallenge(address);
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(challenge.message), kp.secretKey),
    );
    await loginWithWallet(address, sig, verify, decode);
    await expect(
      loginWithWallet(address, sig, verify, decode),
    ).rejects.toThrow(/No active challenge/);
  });
});

describe('HTTP /api/auth/wallet/* end-to-end', () => {
  const app = createApp();

  it('challenge → verify happy path', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const ch = await request(app)
      .post('/api/auth/wallet/challenge')
      .send({ address });
    expect(ch.status).toBe(200);
    expect(ch.body.message).toContain(address);

    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(ch.body.message), kp.secretKey),
    );
    const verifyRes = await request(app)
      .post('/api/auth/wallet/verify')
      .send({ address, signature: sig });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.token).toBeTruthy();
    expect(verifyRes.body.user.email).toContain('@wallet.chainbook.local');
  });

  it('rejects invalid signature', async () => {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    await request(app).post('/api/auth/wallet/challenge').send({ address });
    const wrongSig = bs58.encode(new Uint8Array(64).fill(0));
    const res = await request(app)
      .post('/api/auth/wallet/verify')
      .send({ address, signature: wrongSig });
    expect(res.status).toBe(401);
  });
});
