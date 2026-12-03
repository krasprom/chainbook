/**
 * Identity provider helpers — Google OAuth + Solana wallet sign-in.
 *
 * Both functions resolve to a *user* record (created if absent) and a JWT.
 * Verifiers are injectable so tests can swap them for stubs.
 */
import { OAuth2Client, type LoginTicket } from 'google-auth-library';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { users, authIdentities, type User } from '../db/schema.js';
import { signToken, signAccountLinkToken, type AccountLinkClaims } from '../middleware/auth.js';
import { BoundedMap } from '../lib/bounded-map.js';

// Thrown when an OAuth login's email matches a pre-existing email+password
// account: we won't silently mint a duplicate (that orphans the user's data) and
// we can't auto-link without proof the OAuth user owns the password account.
// Carries a short-lived link token; the caller surfaces it so the user confirms
// their password at /api/auth/link. (AUTH-002)
export class AccountLinkRequiredError extends Error {
  constructor(public readonly linkToken: string, public readonly email: string) {
    super('account_link_required');
    this.name = 'AccountLinkRequiredError';
  }
}

// ─── Google ─────────────────────────────────────────────────────────────────

export interface GoogleProfile {
  sub: string;
  email: string;
  name?: string | undefined;
  picture?: string | undefined;
  emailVerified: boolean;
}

export type GoogleVerifier = (idToken: string) => Promise<GoogleProfile>;

let cachedClient: OAuth2Client | null = null;
function googleClient(): OAuth2Client {
  if (!cachedClient) cachedClient = new OAuth2Client();
  return cachedClient;
}

export const verifyGoogleIdToken: GoogleVerifier = async (idToken) => {
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID not configured');
  const ticket: LoginTicket = await googleClient().verifyIdToken({
    idToken,
    audience: clientId,
  });
  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email) throw new Error('Google id_token missing sub/email');
  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
    emailVerified: payload.email_verified === true,
  };
};

// ─── Common: identity lookup / user upsert ─────────────────────────────────

async function findOrCreateUser(opts: {
  provider: 'email' | 'google' | 'wallet' | 'github';
  subject: string;
  email: string;
  name: string;
  metadata?: Record<string, unknown>;
  // Whether the calling provider proved ownership of `email`. Only verified
  // providers may auto-link into an existing account by email.
  emailVerified: boolean;
}): Promise<User> {
  const db = getDb();

  // 1. Existing identity wins
  const [identity] = await db
    .select()
    .from(authIdentities)
    .where(and(eq(authIdentities.provider, opts.provider), eq(authIdentities.subject, opts.subject)));
  if (identity) {
    const [u] = await db.select().from(users).where(eq(users.id, identity.userId));
    if (u) return u;
  }

  // 2. Auto-link by email — but ONLY when this is a verified login AND the
  // existing account already proved its email. Otherwise an attacker who
  // pre-registers a victim's email via email+password (never verified) would
  // get the victim's later OAuth login merged into the attacker's account
  // (account pre-hijacking). In that case we fall through to creating a
  // separate account instead.
  const [existingByEmail] = await db.select().from(users).where(eq(users.email, opts.email));
  let user: User | undefined =
    existingByEmail && opts.emailVerified && existingByEmail.emailVerified
      ? existingByEmail
      : undefined;

  // 3. Otherwise create a fresh user (no password). If the email is already
  // taken by an unverified account we can't reuse it (unique constraint), so
  // mint a provider-scoped synthetic address to keep accounts isolated.
  if (!user) {
    // An OAuth login (verified email) that collides with a pre-existing
    // email+password account: don't mint an orphaned duplicate — require the
    // user to confirm that password to link the OAuth identity in. Only when the
    // existing account actually has a password (otherwise password-confirm can't
    // prove ownership, so we keep the safe synthetic-duplicate fallback). (AUTH-002)
    if (
      (opts.provider === 'google' || opts.provider === 'github') &&
      existingByEmail?.passwordHash
    ) {
      throw new AccountLinkRequiredError(
        signAccountLinkToken({
          provider: opts.provider,
          subject: opts.subject,
          email: opts.email,
          name: opts.name,
        }),
        opts.email,
      );
    }
    const emailToUse =
      existingByEmail !== undefined
        ? `${opts.provider}:${opts.subject}@linked.chainbook.local`
        : opts.email;
    const [created] = await db
      .insert(users)
      .values({
        email: emailToUse,
        passwordHash: null,
        name: opts.name,
        emailVerified: opts.emailVerified,
      })
      .returning();
    if (!created) throw new Error('Failed to create user');
    user = created;
  } else if (opts.emailVerified && !user.emailVerified) {
    // Verified login into a (somehow) unverified matching account — promote it.
    await db.update(users).set({ emailVerified: true }).where(eq(users.id, user.id));
    user.emailVerified = true;
  }

  // 4. Attach the identity record
  await db
    .insert(authIdentities)
    .values({
      userId: user.id,
      provider: opts.provider,
      subject: opts.subject,
      metadata: opts.metadata ?? null,
    })
    .onConflictDoNothing({
      target: [authIdentities.provider, authIdentities.subject],
    });

  return user;
}

/**
 * Fallback for the link flow when the user CAN'T/WON'T confirm the existing
 * password (e.g. the email was pre-registered by someone else, or they decline):
 * create a fresh, isolated account for the verified OAuth identity — the same
 * synthetic-duplicate findOrCreateUser used before the link flow existed. Safe:
 * this only ever creates the OAuth user's OWN new account; it never touches the
 * pre-existing password account. (AUTH-002)
 */
export async function createSeparateOAuthAccount(claims: AccountLinkClaims): Promise<{ token: string; user: User }> {
  const db = getDb();
  const [existing] = await db
    .select()
    .from(authIdentities)
    .where(and(eq(authIdentities.provider, claims.provider), eq(authIdentities.subject, claims.subject)));
  if (existing) {
    // Identity already attached (double-submit) — just log that account in.
    const [u] = await db.select().from(users).where(eq(users.id, existing.userId));
    if (u) return { token: signToken({ userId: u.id, email: u.email }, u.tokenVersion), user: u };
  }
  const [created] = await db
    .insert(users)
    .values({
      email: `${claims.provider}:${claims.subject}@linked.chainbook.local`,
      passwordHash: null,
      name: claims.name,
      emailVerified: true,
    })
    .returning();
  if (!created) throw new Error('Failed to create user');
  await db
    .insert(authIdentities)
    .values({ userId: created.id, provider: claims.provider, subject: claims.subject, metadata: null })
    .onConflictDoNothing({ target: [authIdentities.provider, authIdentities.subject] });
  return { token: signToken({ userId: created.id, email: created.email }, created.tokenVersion), user: created };
}

export async function loginWithGoogle(
  idToken: string,
  verifier: GoogleVerifier = verifyGoogleIdToken,
): Promise<{ token: string; user: User }> {
  const profile = await verifier(idToken);
  if (!profile.emailVerified) {
    throw new Error('Google email is not verified');
  }
  const user = await findOrCreateUser({
    provider: 'google',
    subject: profile.sub,
    email: profile.email,
    name: profile.name ?? profile.email.split('@')[0] ?? '',
    metadata: profile.picture ? { picture: profile.picture } : undefined,
    emailVerified: true, // gated on profile.emailVerified above
  });
  const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
  return { token, user };
}

// ─── GitHub OAuth ──────────────────────────────────────────────────────────
//
// Standard authorization-code flow:
//   1. Frontend opens /api/auth/github/start → redirects to GitHub.
//   2. GitHub bounces back to /api/auth/github/callback?code=…
//   3. We exchange the code for an access token, fetch the user + emails,
//      upsert the identity, and redirect to FRONTEND_URL with the JWT in
//      the URL fragment so the SPA can adopt it without a hop through
//      the search query (which leaks into Referer).

export interface GitHubProfile {
  id: string;
  login: string;
  email: string;
  name?: string | undefined;
  avatarUrl?: string | undefined;
}

export function githubConfigured(): boolean {
  return Boolean(process.env['GITHUB_CLIENT_ID'] && process.env['GITHUB_CLIENT_SECRET']);
}

export async function exchangeGithubCode(code: string): Promise<GitHubProfile> {
  const clientId = process.env['GITHUB_CLIENT_ID'];
  const clientSecret = process.env['GITHUB_CLIENT_SECRET'];
  if (!clientId || !clientSecret) throw new Error('GITHUB_CLIENT_ID / SECRET not configured');

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
  });
  if (!tokenRes.ok) throw new Error(`GitHub token exchange failed (${tokenRes.status})`);
  const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tokenJson.access_token) throw new Error(tokenJson.error ?? 'GitHub returned no access_token');

  const headers = {
    Authorization: `Bearer ${tokenJson.access_token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const [userRes, emailsRes] = await Promise.all([
    fetch('https://api.github.com/user', { headers }),
    fetch('https://api.github.com/user/emails', { headers }),
  ]);
  if (!userRes.ok) throw new Error(`GitHub /user failed (${userRes.status})`);

  const user = (await userRes.json()) as {
    id: number;
    login: string;
    name?: string | null;
    email?: string | null;
    avatar_url?: string;
  };
  // /user.email is null for users who hide it — fall back to the verified
  // primary email from /user/emails (requires `user:email` scope).
  let email = user.email ?? null;
  if (!email && emailsRes.ok) {
    const emails = (await emailsRes.json()) as Array<{
      email: string;
      primary: boolean;
      verified: boolean;
    }>;
    const primary = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified);
    email = primary?.email ?? null;
  }
  if (!email) throw new Error('GitHub account has no verified email accessible');

  return {
    id: String(user.id),
    login: user.login,
    email,
    name: user.name ?? undefined,
    avatarUrl: user.avatar_url,
  };
}

export async function loginWithGithub(code: string): Promise<{ token: string; user: User }> {
  const profile = await exchangeGithubCode(code);
  const user = await findOrCreateUser({
    provider: 'github',
    subject: profile.id,
    email: profile.email,
    name: profile.name ?? profile.login,
    metadata: profile.avatarUrl ? { picture: profile.avatarUrl, login: profile.login } : { login: profile.login },
    emailVerified: true, // exchangeGithubCode only returns verified emails
  });
  const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
  return { token, user };
}

// ─── Solana wallet (challenge / verify) ─────────────────────────────────────

interface Challenge {
  nonce: string;
  message: string;
  expiresAt: number;
}

// Bounded in addition to the TTL: issueWalletChallenge keys by address, so an
// unauthenticated flood of fake addresses could grow this without limit inside
// the 5-min TTL window. The cap evicts the oldest challenge once exceeded.
const MAX_CHALLENGES = 100_000;
const challenges = new BoundedMap<string, Challenge>(MAX_CHALLENGES);
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function pruneChallenges(): void {
  const now = Date.now();
  for (const [k, v] of challenges.entries()) if (v.expiresAt < now) challenges.delete(k);
}

export function issueWalletChallenge(address: string): { nonce: string; message: string } {
  pruneChallenges();
  const nonce = generateNonce();
  const issuedAt = new Date().toISOString();
  const message = [
    'chainbook.me wants you to sign in with your Solana account:',
    address,
    '',
    'Sign in to Chainbook.',
    '',
    'URI: https://chainbook.me',
    'Version: 1',
    'Chain: solana',
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join('\n');
  challenges.set(address, { nonce, message, expiresAt: Date.now() + CHALLENGE_TTL_MS });
  return { nonce, message };
}

function generateNonce(): string {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export type SignatureVerifier = (
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
) => boolean;

export async function loginWithWallet(
  address: string,
  signatureBase58: string,
  verifyEd25519: SignatureVerifier,
  decodeBase58: (s: string) => Uint8Array,
): Promise<{ token: string; user: User }> {
  pruneChallenges();
  const challenge = challenges.get(address);
  if (!challenge || challenge.expiresAt < Date.now()) {
    throw new Error('No active challenge — request a new one');
  }
  let publicKey: Uint8Array;
  let signature: Uint8Array;
  try {
    publicKey = decodeBase58(address);
    signature = decodeBase58(signatureBase58);
  } catch {
    throw new Error('Invalid base58 in address or signature');
  }
  if (publicKey.length !== 32) throw new Error('Address is not a valid Solana public key');
  if (signature.length !== 64) throw new Error('Signature is not a valid ed25519 signature');

  const messageBytes = new TextEncoder().encode(challenge.message);
  if (!verifyEd25519(messageBytes, signature, publicKey)) {
    throw new Error('Signature verification failed');
  }

  challenges.delete(address);

  // Solana base58 addresses are case-sensitive, so the synthetic email keeps
  // the original casing. (Older accounts were created with `.toLowerCase()` —
  // we migrate them in place below once they sign in again, so the address
  // shown in the UI is always the real pubkey.)
  const placeholderEmail = `${address}@wallet.chainbook.local`;
  const user = await findOrCreateUser({
    provider: 'wallet',
    subject: address,
    email: placeholderEmail,
    name: `${address.slice(0, 4)}…${address.slice(-4)}`,
    metadata: { chain: 'solana' },
    // The synthetic @wallet.chainbook.local address is derived from the proven
    // pubkey, so it's owned by definition — never collides with a real email.
    emailVerified: true,
  });
  if (user.email !== placeholderEmail && user.email.toLowerCase() === placeholderEmail.toLowerCase()) {
    const db = getDb();
    await db.update(users).set({ email: placeholderEmail }).where(eq(users.id, user.id));
    user.email = placeholderEmail;
  }
  const token = signToken({ userId: user.id, email: user.email }, user.tokenVersion);
  return { token, user };
}
