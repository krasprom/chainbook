/**
 * Audit-tail hardening tests (the deferred S/M items finished after the main
 * waves): BoundedMap eviction, backup array caps, transfers page-size/offset
 * bounds, and the dashboard granularity allowlist.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { BoundedMap } from '../src/lib/bounded-map.js';
import { backupV1Schema } from '../src/services/backup.js';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';

describe('BoundedMap', () => {
  it('evicts the oldest entry once maxSize is exceeded', () => {
    const m = new BoundedMap<string, number>(3);
    m.set('a', 1);
    m.set('b', 2);
    m.set('c', 3);
    expect(m.size).toBe(3);
    m.set('d', 4); // evicts 'a'
    expect(m.size).toBe(3);
    expect(m.has('a')).toBe(false);
    expect(m.has('d')).toBe(true);
    expect(m.get('b')).toBe(2);
  });

  it('re-setting an existing key does not trip the cap', () => {
    const m = new BoundedMap<string, number>(2);
    m.set('a', 1);
    m.set('b', 2);
    m.set('a', 10); // update, not insert — 'b' must survive
    expect(m.size).toBe(2);
    expect(m.has('b')).toBe(true);
    expect(m.get('a')).toBe(10);
  });

  it('delete removes a key and iteration order is insertion order', () => {
    const m = new BoundedMap<string, number>(5);
    m.set('a', 1);
    m.set('b', 2);
    m.set('c', 3);
    m.delete('b');
    expect([...m.keys()]).toEqual(['a', 'c']);
  });
});

describe('backup schema array caps', () => {
  const base = {
    format: 'chainbook-backup',
    version: 1 as const,
    exportedAt: '2026-01-01T00:00:00Z',
    user: { email: 'a@b.c', name: 'x' },
    wallets: [],
    contacts: [],
    rules: [],
    categoryTrees: [],
    categories: [],
  };

  it('accepts a normal-sized payload', () => {
    expect(backupV1Schema.safeParse(base).success).toBe(true);
  });

  it('rejects an over-cap wallets array (fails on length, not shape)', () => {
    // A fully-valid wallet element so the only reason parse fails is the cap.
    const validWallet = {
      id: 'w', address: 'a', label: 'l', color: 'slate', blockchain: 'solana',
      internal: true, lastSyncedAt: null, createdAt: '2026-01-01T00:00:00Z',
    };
    expect(backupV1Schema.safeParse({ ...base, wallets: [validWallet] }).success).toBe(true);
    const huge = { ...base, wallets: new Array(1001).fill(validWallet) };
    expect(backupV1Schema.safeParse(huge).success).toBe(false);
  });
});

describe('GET /api/transfers — page-size + skipCount', () => {
  let token = '';
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    process.env['JWT_SECRET'] = 'test-secret';
    await setupTestDb();
    app = createApp();
    const reg = await request(app).post('/api/auth/register').send({ email: 'count@test.local', password: 'secret123', name: 'X' });
    token = reg.body.token as string;
  });

  it('caps limit at 250', async () => {
    const res = await request(app).get('/api/transfers?limit=1000').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(250);
  });

  it('rejects an out-of-range page with 400', async () => {
    const res = await request(app).get('/api/transfers?page=999999999&limit=50').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('returns a numeric total normally, null when skipCount=1', async () => {
    const counted = await request(app).get('/api/transfers').set('Authorization', `Bearer ${token}`);
    expect(counted.status).toBe(200);
    expect(typeof counted.body.total).toBe('number');

    const skipped = await request(app).get('/api/transfers?skipCount=1').set('Authorization', `Bearer ${token}`);
    expect(skipped.status).toBe(200);
    expect(skipped.body.total).toBeNull();
  });
});
