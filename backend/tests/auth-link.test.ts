/**
 * AUTH-002: OAuth (Google/GitHub) login whose email matches a pre-existing
 * email+password account must NOT silently mint a synthetic duplicate. Instead
 * it signals "link required"; the user confirms their password at /api/auth/link
 * to attach the OAuth identity to the real account.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import { loginWithGoogle, AccountLinkRequiredError } from '../src/services/auth-providers.js';
import { getDb } from '../src/db/db.js';
import { users, authIdentities } from '../src/db/schema.js';

const EMAIL = 'linkme@example.com';
const PASS = 'correct horse battery';
const profile = { sub: 'g-link-1', email: EMAIL, name: 'G', picture: undefined, emailVerified: true };

let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  app = createApp();
  await request(app).post('/api/auth/register').send({ email: EMAIL, password: PASS, name: 'Pw' });
});

describe('AUTH-002 link-account flow', () => {
  it('OAuth into an existing password account throws AccountLinkRequiredError, not a duplicate', async () => {
    await expect(loginWithGoogle('t', async () => profile)).rejects.toBeInstanceOf(AccountLinkRequiredError);
    const rows = await getDb().select().from(users).where(eq(users.email, EMAIL));
    expect(rows.length).toBe(1); // no synthetic duplicate
  });

  it('POST /api/auth/link attaches the OAuth identity after a correct password confirm', async () => {
    let linkToken = '';
    try {
      await loginWithGoogle('t', async () => profile);
    } catch (e) {
      if (e instanceof AccountLinkRequiredError) linkToken = e.linkToken;
    }
    expect(linkToken).toBeTruthy();

    await request(app).post('/api/auth/link').send({ linkToken, password: 'wrong-password' }).expect(401);

    const ok = await request(app).post('/api/auth/link').send({ linkToken, password: PASS }).expect(200);
    expect(ok.body.token).toBeTruthy();

    const idents = await getDb().select().from(authIdentities).where(eq(authIdentities.subject, 'g-link-1'));
    expect(idents.length).toBe(1); // identity now attached to the real account
    const rows = await getDb().select().from(users).where(eq(users.email, EMAIL));
    expect(rows.length).toBe(1); // still no duplicate

    // A subsequent OAuth login now resolves to the same account (identity wins).
    const again = await loginWithGoogle('t2', async () => profile);
    expect(again.user.id).toBe(idents[0]!.userId);
  });
});
