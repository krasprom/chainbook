import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { z } from 'zod';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { eq, and, sql } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import {
  users,
  authIdentities,
  rules as rulesTable,
  categoryTrees,
  type User,
} from '../db/schema.js';
import { authMiddleware, signToken, verifyAccountLinkToken } from '../middleware/auth.js';
import { authLimiter, challengeLimiter, signupLimiter } from '../middleware/rate-limit.js';
import { BoundedMap } from '../lib/bounded-map.js';
import { featuresForUser } from '../services/module-registry.js';
import {
  issueWalletChallenge,
  loginWithGoogle,
  loginWithWallet,
  loginWithGithub,
  githubConfigured,
  AccountLinkRequiredError,
  createSeparateOAuthAccount,
} from '../services/auth-providers.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).default(''),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// ─── POST /api/auth/register ────────────────────────────────────────────────

router.post('/register', signupLimiter, authLimiter, async (req: Request, res: Response) => {
  try {
    const body = registerSchema.parse(req.body);
    const db = getDb();
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, body.email));
    if (existing) {
      res.status(409).json({ error: 'Email already registered' });
      return;
    }

    // New accounts use argon2id (cheap to verify, expensive to brute-force).
    // Existing bcrypt hashes still work via verifyPassword().
    const hash = await argon2Hash(body.password);
    const [user] = await db
      .insert(users)
      .values({ email: body.email, passwordHash: hash, name: body.name })
      .returning();
    if (!user) {
      res.status(500).json({ error: 'Failed to create user' });
      return;
    }

    await db
      .insert(authIdentities)
      .values({ userId: user.id, provider: 'email', subject: body.email })
      .onConflictDoNothing({ target: [authIdentities.provider, authIdentities.subject] });

    await ensureDefaults(user.id);

    const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
    res.status(201).json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Register error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── POST /api/auth/login ───────────────────────────────────────────────────

router.post('/login', authLimiter, async (req: Request, res: Response) => {
  try {
    const body = loginSchema.parse(req.body);
    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.email, body.email));
    if (!user || !user.passwordHash) {
      // Run one verify against a dummy hash so the unknown-email path costs the
      // same argon2 work as the known-email path — else login timing leaks
      // whether an email is registered (account-enumeration oracle). (AUTH-001)
      await verifyPassword(body.password, await getDummyPasswordHash());
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    const valid = await verifyPassword(body.password, user.passwordHash);
    if (!valid) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
    res.json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── POST /api/auth/google ─────────────────────────────────────────────────

router.post('/google', authLimiter, async (req: Request, res: Response) => {
  try {
    const { idToken } = z.object({ idToken: z.string().min(1) }).parse(req.body);
    const { token, user } = await loginWithGoogle(idToken);
    await ensureDefaults(user.id);
    res.json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    // Email collides with an existing password account — ask the client to
    // confirm the password at /api/auth/link instead of creating a duplicate.
    if (err instanceof AccountLinkRequiredError) {
      res.status(409).json({ linkRequired: true, linkToken: err.linkToken, email: err.email });
      return;
    }
    // Log the detail server-side; return a generic message so internal error
    // text (DB/provider internals) doesn't leak to the client.
    console.error('Google sign-in error:', err);
    res.status(401).json({ error: 'Google sign-in failed' });
  }
});

// ─── POST /api/auth/link ───────────────────────────────────────────────────
// Completes the AUTH-002 link flow: an OAuth login whose email matched a
// pre-existing password account returned a short-lived linkToken; the user now
// confirms that password to attach the OAuth identity to their real account
// (rather than getting an orphaned duplicate). The password confirmation is what
// proves ownership — the linkToken alone only proves we verified the OAuth side.
router.post('/link', authLimiter, async (req: Request, res: Response) => {
  try {
    const { linkToken, password, separate } = z
      .object({
        linkToken: z.string().min(1),
        password: z.string().min(1).optional(),
        separate: z.boolean().optional(),
      })
      .parse(req.body);
    const claims = verifyAccountLinkToken(linkToken);
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired link request' });
      return;
    }
    // Decline-to-link: create a fresh isolated account for the OAuth identity
    // instead (no password needed — the token already proves the OAuth side).
    if (separate) {
      const { token, user } = await createSeparateOAuthAccount(claims);
      await ensureDefaults(user.id);
      res.json({ token, user: toPublicUser(user) });
      return;
    }
    if (!password) {
      res.status(400).json({ error: 'Password required to link' });
      return;
    }
    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.email, claims.email));
    if (!user || !user.passwordHash) {
      res.status(401).json({ error: 'Could not link account' });
      return;
    }
    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      res.status(401).json({ error: 'Incorrect password' });
      return;
    }
    await db
      .insert(authIdentities)
      .values({ userId: user.id, provider: claims.provider, subject: claims.subject, metadata: null })
      .onConflictDoNothing({ target: [authIdentities.provider, authIdentities.subject] });
    // The OAuth provider proved this email → mark verified so future OAuth
    // logins auto-link cleanly instead of re-prompting.
    if (!user.emailVerified) {
      await db.update(users).set({ emailVerified: true }).where(eq(users.id, user.id));
      user.emailVerified = true;
    }
    await ensureDefaults(user.id);
    const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
    res.json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Account link error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/auth/providers ───────────────────────────────────────────────
// Tells the frontend which third-party buttons to render. Each one is on
// only when its env vars are set, so the UI stays clean in dev.
router.get('/providers', (_req: Request, res: Response) => {
  res.json({
    google: Boolean(process.env['GOOGLE_CLIENT_ID']),
    github: githubConfigured(),
  });
});

// ─── GET /api/auth/github/start ────────────────────────────────────────────
// Redirects the browser to GitHub's authorize URL. The `state` param is a
// short random nonce so the callback can verify the round-trip.
// Bounded in addition to the TTL: /github/start is unauthenticated, so a flood
// of starts could grow this without limit inside the 10-min window. The cap
// evicts the oldest nonce once exceeded.
const MAX_GITHUB_STATES = 100_000;
const githubStateCookies = new BoundedMap<string, number>(MAX_GITHUB_STATES); // nonce → expiresAt
function pruneGithubStates(): void {
  const now = Date.now();
  for (const [k, v] of githubStateCookies.entries()) if (v < now) githubStateCookies.delete(k);
}

const GITHUB_STATE_COOKIE = 'gh_oauth_state';

// Minimal cookie reader — we only need one value and don't want a cookie-parser
// dependency. Returns the first matching cookie value or undefined.
function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

router.get('/github/start', (req: Request, res: Response) => {
  const clientId = process.env['GITHUB_CLIENT_ID'];
  if (!clientId) {
    res.status(503).json({ error: 'GitHub sign-in is not configured' });
    return;
  }
  pruneGithubStates();
  const state = generateNonce();
  githubStateCookies.set(state, Date.now() + 10 * 60 * 1000);
  // Bind the state to THIS browser: the callback requires the same nonce to
  // come back in an HttpOnly SameSite=Lax cookie. Without it an attacker could
  // start a flow and trick a victim into completing it (login-CSRF), logging
  // the victim into the attacker's account.
  res.cookie(GITHUB_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env['NODE_ENV'] === 'production',
    maxAge: 10 * 60 * 1000,
    path: '/api/auth/github',
  });
  const apiBase = process.env['API_BASE_URL'] ?? '';
  const redirect = (req.query['redirect'] as string | undefined) ?? '';
  const callback = `${apiBase}/api/auth/github/callback`;
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', callback);
  url.searchParams.set('scope', 'read:user user:email');
  url.searchParams.set('state', `${state}:${encodeURIComponent(redirect)}`);
  res.redirect(url.toString());
});

// ─── GET /api/auth/github/callback ─────────────────────────────────────────
router.get('/github/callback', async (req: Request, res: Response) => {
  try {
    const code = req.query['code'] as string | undefined;
    const stateParam = req.query['state'] as string | undefined;
    if (!code || !stateParam) {
      res.status(400).send('Missing code/state');
      return;
    }
    const [nonce, redirect] = stateParam.split(':');
    const cookieNonce = readCookie(req, GITHUB_STATE_COOKIE);
    // Require BOTH the server-side record AND the browser cookie to match the
    // returned state. The cookie binds the flow to the browser that started it.
    if (!nonce || !githubStateCookies.has(nonce) || cookieNonce !== nonce) {
      res.status(400).send('Invalid state');
      return;
    }
    githubStateCookies.delete(nonce);
    res.clearCookie(GITHUB_STATE_COOKIE, { path: '/api/auth/github' });

    const { token, user } = await loginWithGithub(code);
    await ensureDefaults(user.id);

    // Bounce back to the SPA with the token in the URL fragment so it doesn't
    // hit access logs. The SPA reads it on /auth/oauth-return.
    const frontend = process.env['FRONTEND_URL'] ?? '/';
    const target = redirect ? decodeURIComponent(redirect) : '/transfers';
    const url = new URL('/auth/oauth-return', frontend);
    url.hash = `token=${encodeURIComponent(token)}&user=${encodeURIComponent(JSON.stringify(toPublicUser(user)))}&next=${encodeURIComponent(target)}`;
    res.redirect(url.toString());
  } catch (err) {
    const frontend = process.env['FRONTEND_URL'] ?? '/';
    // Email collides with an existing password account — bounce to the SPA with a
    // linkToken so the user confirms their password (AUTH-002), not a duplicate.
    if (err instanceof AccountLinkRequiredError) {
      const url = new URL('/auth/oauth-return', frontend);
      url.hash = `linkToken=${encodeURIComponent(err.linkToken)}&email=${encodeURIComponent(err.email)}`;
      res.redirect(url.toString());
      return;
    }
    console.error('GitHub callback error:', err);
    const url = new URL('/login', frontend);
    // Generic message in the user-facing redirect; detail is logged above.
    url.searchParams.set('error', 'GitHub sign-in failed');
    res.redirect(url.toString());
  }
});

function generateNonce(): string {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ─── POST /api/auth/wallet/challenge ───────────────────────────────────────

router.post('/wallet/challenge', challengeLimiter, (req: Request, res: Response) => {
  try {
    const { address } = z
      .object({ address: z.string().min(32).max(64) })
      .parse(req.body);
    res.json(issueWalletChallenge(address));
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    res.status(400).json({ error: 'Could not issue challenge' });
  }
});

// ─── POST /api/auth/wallet/verify ──────────────────────────────────────────

router.post('/wallet/verify', authLimiter, async (req: Request, res: Response) => {
  try {
    const { address, signature } = z
      .object({
        address: z.string().min(32).max(64),
        signature: z.string().min(64),
      })
      .parse(req.body);

    const { token, user } = await loginWithWallet(
      address,
      signature,
      (msg, sig, pk) => nacl.sign.detached.verify(msg, sig, pk),
      (s) => bs58.decode(s),
    );
    await ensureDefaults(user.id);
    res.json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    const message = err instanceof Error ? err.message : 'Wallet sign-in failed';
    res.status(401).json({ error: message });
  }
});

// ─── GET /api/auth/me ───────────────────────────────────────────────────────

router.get('/me', authMiddleware, async (req: Request, res: Response) => {
  if (!req.auth) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, req.auth.userId));
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json({ user: { ...toPublicUser(user), features: await featuresForUser(user.id) } });
});

// ─── PUT /api/auth/profile ──────────────────────────────────────────────────
// Update mutable user fields. Omit a key to leave it untouched; pass `null`
// to clear a nullable column. Email changes also rewrite the matching
// `auth_identities(provider='email')` row so the user can still sign in
// with the new address.

const updateProfileSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  email: z.string().email().optional(),
  language: z.string().min(2).max(8).optional(),
  country: z.string().min(2).max(8).nullable().optional(),
  timezone: z.string().min(1).max(64).nullable().optional(),
  timeFormat: z.enum(['12h', '24h']).nullable().optional(),
});

router.put('/profile', authMiddleware, async (req: Request, res: Response) => {
  if (!req.auth) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  try {
    const body = updateProfileSchema.parse(req.body);
    if (Object.keys(body).length === 0) {
      res.status(400).json({ error: 'No fields to update' });
      return;
    }
    const db = getDb();
    const [current] = await db.select().from(users).where(eq(users.id, req.auth.userId));
    if (!current) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Email uniqueness check first — bail before we touch anything if
    // the requested email is already in use by another user.
    if (body.email !== undefined && body.email !== current.email) {
      const [collision] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, body.email));
      if (collision && collision.id !== current.id) {
        res.status(409).json({ error: 'Email already in use' });
        return;
      }
    }

    const emailChanged = body.email !== undefined && body.email !== current.email;

    const update: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) update.name = body.name;
    if (body.email !== undefined) update.email = body.email;
    if (body.language !== undefined) update.language = body.language;
    if (body.country !== undefined) update.country = body.country;
    if (body.timeFormat !== undefined) update.timeFormat = body.timeFormat;
    if (body.timezone !== undefined) update.timezone = body.timezone;
    // Changing the account email is a credential change: revoke other sessions
    // by bumping token_version (the caller is re-issued a fresh token below).
    const newTokenVersion = emailChanged ? current.tokenVersion + 1 : current.tokenVersion;
    if (emailChanged) update.tokenVersion = newTokenVersion;

    const [updated] = await db
      .update(users)
      .set(update)
      .where(eq(users.id, current.id))
      .returning();
    if (!updated) {
      res.status(500).json({ error: 'Failed to update profile' });
      return;
    }

    // Rewrite the email-provider identity row so sign-in with the new
    // address keeps working. Other providers (Google/GitHub/wallet) carry
    // their own subjects and are unaffected by an account-email rename.
    if (emailChanged) {
      await db
        .update(authIdentities)
        .set({ subject: body.email! })
        .where(
          and(
            eq(authIdentities.userId, current.id),
            eq(authIdentities.provider, 'email'),
            eq(authIdentities.subject, current.email),
          ),
        );
    }

    const responseBody: { user: ReturnType<typeof toPublicUser>; token?: string } = {
      user: toPublicUser(updated),
    };
    if (emailChanged) {
      responseBody.token = signToken({ userId: updated.id, email: updated.email }, newTokenVersion);
    }
    res.json(responseBody);
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update profile error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── POST /api/auth/password ────────────────────────────────────────────────
// Set or change the account password.
//  - If the user already has a passwordHash, `currentPassword` is required
//    and must verify (defense-in-depth — an authenticated session alone
//    shouldn't let an attacker take the account over with a new password).
//  - If the user has no passwordHash yet (wallet/Google/GitHub-only),
//    `currentPassword` may be omitted: they're upgrading to email+password.
//    We also ensure an `auth_identities(provider='email')` row exists so
//    the regular email login flow works afterwards.

const passwordSchema = z.object({
  currentPassword: z.string().min(1).optional(),
  newPassword: z.string().min(6),
});

router.post('/password', authMiddleware, async (req: Request, res: Response) => {
  if (!req.auth) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  try {
    const body = passwordSchema.parse(req.body);
    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.id, req.auth.userId));
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    if (user.passwordHash) {
      if (!body.currentPassword) {
        res.status(400).json({ error: 'Current password is required' });
        return;
      }
      const ok = await verifyPassword(body.currentPassword, user.passwordHash);
      if (!ok) {
        res.status(401).json({ error: 'Current password is incorrect' });
        return;
      }
    }

    const newHash = await argon2Hash(body.newPassword);
    // Bump token_version so JWTs issued before this password change stop
    // working (a stolen/old token can't survive a reset). The caller gets a
    // freshly-signed token below so their current session stays alive while
    // every other session is revoked.
    const newTokenVersion = user.tokenVersion + 1;
    await db
      .update(users)
      .set({ passwordHash: newHash, tokenVersion: newTokenVersion, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    // First-time password set on a wallet/OAuth-born account: also make
    // sure the email-provider identity row exists so the user can log in
    // with email afterwards. Idempotent for accounts that already have one.
    if (!user.passwordHash) {
      await db
        .insert(authIdentities)
        .values({ userId: user.id, provider: 'email', subject: user.email })
        .onConflictDoNothing({ target: [authIdentities.provider, authIdentities.subject] });
    }

    const token = signToken({ userId: user.id, email: user.email }, newTokenVersion);
    res.json({ ok: true, token });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    console.error('Update password error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/auth/identities ───────────────────────────────────────────────
// Lists the providers linked to the current user. Frontend uses this to
// show "Set password" vs "Change password" copy and to display which
// sign-in methods are active on this account.

router.get('/identities', authMiddleware, async (req: Request, res: Response) => {
  if (!req.auth) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const db = getDb();
  const rows = await db
    .select({ provider: authIdentities.provider, subject: authIdentities.subject })
    .from(authIdentities)
    .where(eq(authIdentities.userId, req.auth.userId));
  const [user] = await db
    .select({ hasPassword: users.passwordHash })
    .from(users)
    .where(eq(users.id, req.auth.userId));
  res.json({
    identities: rows,
    hasPassword: Boolean(user?.hasPassword),
  });
});

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Verify a plaintext password against either an argon2id or a bcrypt hash.
 * Bcrypt hashes start with `$2`; argon2id hashes start with `$argon2`.
 * Mixed-mode support means accounts created before C7 keep working.
 */
async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  if (hash.startsWith('$argon2')) return argon2Verify(hash, plain);
  if (hash.startsWith('$2')) return bcrypt.compare(plain, hash);
  return false;
}

// Lazily-computed once: a real argon2id hash used only to equalize login timing
// on the unknown-email path (AUTH-001). Not a secret — its only job is to make
// argon2Verify do the same work whether or not the account exists.
let dummyPasswordHashPromise: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = argon2Hash('login-timing-equalizer-not-a-secret');
  }
  return dummyPasswordHashPromise;
}

function toPublicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    language: u.language,
    country: u.country,
    timezone: u.timezone,
    timeFormat: u.timeFormat,
    avatarUrl: u.avatarUrl,
  };
}

const DEFAULT_RULES: ReadonlyArray<{
  ruleType: string;
  config: Record<string, unknown>;
  defaultEnabled: boolean;
}> = [
  // All display rules ship enabled by default — the lone exception is
  // hide_below_amount, which silently hides legitimate small transfers and
  // therefore needs an explicit opt-in from the user.
  // (hide_fee used to live here; it's now a local toggle on Transfers.)
  { ruleType: 'hide_below_amount', config: { threshold_usd: 0.01 }, defaultEnabled: false },
  { ruleType: 'hide_nft', config: {}, defaultEnabled: true },
  { ruleType: 'hide_type', config: { type: '' }, defaultEnabled: true },
  // User-defined "spam mint" list. Matching transfers are flagged as
  // is_spam at sync time AND retroactively when the rule's config
  // changes — so user can hide a token-spam campaign with a single
  // edit. Empty lists = no-op.
  { ruleType: 'mark_spam_mint', config: { mints: [], symbols: [] }, defaultEnabled: true },
  {
    ruleType: 'group_transfers',
    config: { types: ['TRANSFER', 'SOL_TRANSFER', 'SPL_TRANSFER', 'TRANSFER_CHECKED'] },
    defaultEnabled: true,
  },
  {
    ruleType: 'group_nft',
    config: { types: ['BUY_NFT', 'SELL_NFT', 'BUY_BID_NFT', 'SELL_BID_NFT', 'NFT_TRANSFER'] },
    defaultEnabled: true,
  },
];

const DEFAULT_TREES: ReadonlyArray<{ name: string; treeType: 'balance_sheet' | 'custom' }> = [
  { name: 'Balance Sheet', treeType: 'balance_sheet' },
  { name: 'Custom 1', treeType: 'custom' },
  { name: 'Custom 2', treeType: 'custom' },
];

async function ensureDefaults(userId: string): Promise<void> {
  const db = getDb();
  for (const rule of DEFAULT_RULES) {
    await db
      .insert(rulesTable)
      .values({
        userId,
        ruleType: rule.ruleType,
        config: rule.config,
        enabled: rule.defaultEnabled,
      })
      .onConflictDoNothing({ target: [rulesTable.userId, rulesTable.ruleType] });
  }
  const [counter] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(categoryTrees)
    .where(eq(categoryTrees.userId, userId));
  if (counter && counter.count === 0) {
    await db.insert(categoryTrees).values(DEFAULT_TREES.map((t) => ({ userId, ...t })));
  }
}

export default router;
