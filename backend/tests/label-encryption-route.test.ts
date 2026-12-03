import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

let app: ReturnType<typeof createApp>;
let token = ''; let userId = '';

describe('label-encryption route', () => {
  beforeAll(async () => {
    process.env['JWT_SECRET'] = 'test-secret';
    await setupTestDb();
    app = createApp();
    const [u] = await getDb().insert(users).values({ email: 'enc@example.com', passwordHash: 'x' }).returning();
    userId = u!.id;
    token = signToken({ userId: u!.id, email: u!.email });
  });

  it('GET returns disabled for a fresh user', async () => {
    const res = await request(app).get('/api/label-encryption').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it('enable then GET reflects enabled with wrapped keys but no DEK', async () => {
    const enable = await request(app).post('/api/label-encryption/enable').set('Authorization', `Bearer ${token}`).send({
      wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
      kdfParams: { algo: 'argon2id', m: 19456, t: 2, p: 1 }, verifier: 'vf', labels: [],
    });
    expect(enable.status).toBe(200);
    const res = await request(app).get('/api/label-encryption').set('Authorization', `Bearer ${token}`);
    expect(res.body).toMatchObject({ enabled: true, wrappedPass: 'wp', verifier: 'vf' });
    expect(JSON.stringify(res.body)).not.toContain('"dek"');
  });

  it('rejects an oversized labels payload (hard cap)', async () => {
    const labels = Array.from({ length: 60000 }, (_, i) => ({ type: 'contact', id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, enc: 'enc:v1:x' }));
    const res = await request(app).post('/api/label-encryption/enable').set('Authorization', `Bearer ${token}`).send({
      wrappedPass: 'wp', wrappedRecovery: 'wr', saltPass: 'sp', saltRecovery: 'sr',
      kdfParams: { algo: 'argon2id', m: 19456, t: 2, p: 1 }, verifier: 'vf', labels,
    });
    expect([400, 413]).toContain(res.status);
  });

  it('requires auth', async () => {
    const res = await request(app).get('/api/label-encryption');
    expect(res.status).toBe(401);
  });
});
