/**
 * Wave 2 auth hardening (audit 2026-06):
 *  - session invalidation: changing the password revokes old JWTs and returns
 *    a fresh one to the caller
 *  - the async auth middleware still admits a valid token
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
});

const app = createApp();

async function register(email: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password: 'secret123', name: 'X' });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

describe('Wave 2: session invalidation on password change', () => {
  it('old token is rejected after password change; new token works', async () => {
    const oldToken = await register('wave2-pw@example.com');

    // Old token works before the change.
    const before = await request(app)
      .get('/api/wallets')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(before.status).toBe(200);

    // Change the password — response carries a fresh token.
    const change = await request(app)
      .post('/api/auth/password')
      .set('Authorization', `Bearer ${oldToken}`)
      .send({ currentPassword: 'secret123', newPassword: 'newsecret456' });
    expect(change.status).toBe(200);
    const newToken = change.body.token as string;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    // Old token is now revoked.
    const afterOld = await request(app)
      .get('/api/wallets')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(afterOld.status).toBe(401);

    // New token works.
    const afterNew = await request(app)
      .get('/api/wallets')
      .set('Authorization', `Bearer ${newToken}`);
    expect(afterNew.status).toBe(200);
  });

  it('rejects a missing/garbage token', async () => {
    const res = await request(app)
      .get('/api/wallets')
      .set('Authorization', 'Bearer not.a.jwt');
    expect(res.status).toBe(401);
  });
});
