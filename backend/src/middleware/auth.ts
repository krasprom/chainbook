import { Request, Response, NextFunction } from 'express';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { JWT_SECRET } from '../lib/jwt-secret.js';
import { getDb } from '../db/db.js';
import { users } from '../db/schema.js';

export interface AuthPayload {
  userId: string;
  email: string;
}

// Claims actually stored in the JWT: AuthPayload + the token version captured
// at sign time. The version lets credential changes revoke old tokens.
interface TokenClaims extends AuthPayload {
  tv?: number;
}

// Extend Express Request to include auth info
declare global {
  namespace Express {
    interface Request {
      auth?: AuthPayload;
    }
  }
}

/**
 * JWT authentication middleware.
 * Expects `Authorization: Bearer <token>` header. Verifies the signature AND
 * that the token's version matches the user's current token_version (bumped on
 * password/email change), so old tokens are rejected after a credential change.
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header' });
    return;
  }

  const token = header.slice(7);
  let claims: TokenClaims;
  try {
    claims = jwt.verify(token, JWT_SECRET) as TokenClaims;
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  // Reject tokens whose version is stale relative to the user's current one.
  // Tokens minted before this field existed (tv undefined) are treated as
  // version 0, matching the column default, so they keep working until rotated.
  const db = getDb();
  const [user] = await db
    .select({ tokenVersion: users.tokenVersion })
    .from(users)
    .where(eq(users.id, claims.userId));
  if (!user || (claims.tv ?? 0) !== user.tokenVersion) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  req.auth = { userId: claims.userId, email: claims.email };
  next();
}

/**
 * Sign a JWT for the given user. `tokenVersion` is embedded so the middleware
 * can revoke the token after a credential change bumps it.
 */
export function signToken(payload: AuthPayload, tokenVersion = 0): string {
  const expiresIn = (process.env['JWT_EXPIRES_IN'] ?? '7d') as SignOptions['expiresIn'];
  return jwt.sign({ ...payload, tv: tokenVersion }, JWT_SECRET, { expiresIn });
}

// Short-lived, single-purpose token proving WE verified an OAuth identity, so
// the /auth/link endpoint can pair it with a password confirmation to attach the
// OAuth identity to a pre-existing email+password account (AUTH-002). The
// distinct `purpose` means it is NOT accepted as a session token by
// authMiddleware (which reads `userId`/`tv`, absent here).
export interface AccountLinkClaims {
  provider: 'google' | 'github';
  subject: string;
  email: string;
  name: string;
}
interface LinkTokenClaims extends AccountLinkClaims { purpose: 'account_link' }

export function signAccountLinkToken(claims: AccountLinkClaims): string {
  return jwt.sign({ ...claims, purpose: 'account_link' } satisfies LinkTokenClaims, JWT_SECRET, {
    expiresIn: '15m',
  });
}

/** Verify + decode a link token. Returns null on any invalid/expired/mismatched token. */
export function verifyAccountLinkToken(token: string): AccountLinkClaims | null {
  try {
    const c = jwt.verify(token, JWT_SECRET) as LinkTokenClaims;
    if (c.purpose !== 'account_link' || !c.provider || !c.subject || !c.email) return null;
    return { provider: c.provider, subject: c.subject, email: c.email, name: c.name };
  } catch {
    return null;
  }
}
