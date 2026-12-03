import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { setupTestDb } from './helpers/test-db.js';
import { createApp } from '../src/app.js';
import { hasEntitlement, grantEntitlement, revokeEntitlement, listActiveEntitlements } from '../src/services/entitlements.js';
import { markModuleEnabled, featuresForUser, _resetModuleRegistryForTests, featureForKind } from '../src/services/module-registry.js';

const app = createApp();
let token = '';
let userId = '';

beforeEach(async () => {
  process.env['JWT_SECRET'] = 'test-secret';
  _resetModuleRegistryForTests();
  await setupTestDb();
  const reg = await request(app).post('/api/auth/register').send({ email: 'e@x.io', password: 'secret123', name: 'E' });
  token = reg.body.token;
  userId = reg.body.user.id;
});

describe('entitlements', () => {
  it('grant, expiry and revoke', async () => {
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    expect(await hasEntitlement(userId, 'validators')).toBe(true);
    await grantEntitlement(userId, 'validators', { source: 'billing', expiresAt: new Date(Date.now() - 1000) });
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
    expect(await listActiveEntitlements(userId)).toEqual([]);
    await grantEntitlement(userId, 'validators', { source: 'admin', expiresAt: null });
    await revokeEntitlement(userId, 'validators');
    expect(await hasEntitlement(userId, 'validators')).toBe(false);
  });

  it('features = active entitlements ∩ enabled modules', async () => {
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    expect(await featuresForUser(userId)).toEqual([]);
    markModuleEnabled('validators');
    expect(await featuresForUser(userId)).toEqual(['validators']);
    expect(featureForKind('validator_vote')).toBe('validators');
    expect(featureForKind('wallet')).toBeNull();
  });

  it('GET /api/auth/me returns features', async () => {
    markModuleEnabled('validators');
    await grantEntitlement(userId, 'validators', { source: 'admin' });
    const r = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.user.features).toEqual(['validators']);
  });
});
