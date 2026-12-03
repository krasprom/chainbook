import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, appLogs } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

let app: ReturnType<typeof createApp>;
let token = '';
let otherToken = '';

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  await setupTestDb();
  app = createApp();
  const db = getDb();
  const [u] = await db.insert(users).values({ email: 'me@example.com', passwordHash: 'x' }).returning();
  const [other] = await db.insert(users).values({ email: 'them@example.com', passwordHash: 'x' }).returning();
  token = signToken({ userId: u!.id, email: u!.email });
  otherToken = signToken({ userId: other!.id, email: other!.email });
  await db.insert(appLogs).values([
    { userId: u!.id, walletId: null, level: 'info', eventKind: 'sync_started', message: 'mine' },
    { userId: other!.id, walletId: null, level: 'info', eventKind: 'sync_started', message: 'theirs' },
  ]);
});

describe('GET /api/logs', () => {
  it('returns only the caller\'s rows', async () => {
    const r = await request(app).get('/api/logs').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    const messages = (r.body.data as { message: string }[]).map((x) => x.message);
    expect(messages).toContain('mine');
    expect(messages).not.toContain('theirs');
  });

  it('export returns text/plain with the caller\'s rows only', async () => {
    const r = await request(app).get('/api/logs/export').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/plain/);
    expect(r.text).toContain('mine');
    expect(r.text).not.toContain('theirs');
  });

  it('DELETE clears only the caller\'s rows', async () => {
    const r = await request(app).delete('/api/logs').set('Authorization', `Bearer ${otherToken}`);
    expect(r.status).toBe(200);
    expect(r.body.deleted).toBe(1);
    const db = getDb();
    const left = await db.select().from(appLogs);
    expect(left).toHaveLength(1); // only 'mine' survives
  });
});
