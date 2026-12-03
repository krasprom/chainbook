import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAuthStore } from '@/stores/auth';
import { isTokenExpired } from '@/api/client';

function b64url(o: object): string {
  return btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function jwt(payload: object): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}
const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('isTokenExpired', () => {
  it('reports a past-exp token as expired', () => {
    expect(isTokenExpired(jwt({ exp: nowSec() - 10 }))).toBe(true);
  });
  it('reports a future-exp token as valid', () => {
    expect(isTokenExpired(jwt({ exp: nowSec() + 3600 }))).toBe(false);
  });
  it('treats a malformed token as expired', () => {
    expect(isTokenExpired('not-a-jwt')).toBe(true);
  });
  it('treats a token without exp as not-expired (server is the final judge)', () => {
    expect(isTokenExpired(jwt({ userId: 'u' }))).toBe(false);
  });
});

describe('auth store hydrate() with a stale token', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it('purges an expired token so the app is NOT authenticated (no half-auth → onboarding)', () => {
    localStorage.setItem('chainbook.token', jwt({ userId: 'u', email: 'e@x', exp: nowSec() - 5 }));
    localStorage.setItem('chainbook.user', JSON.stringify({ id: 'u', email: 'e@x' }));
    const auth = useAuthStore();
    auth.hydrate();
    expect(auth.isAuthenticated).toBe(false);
    expect(localStorage.getItem('chainbook.token')).toBeNull();
    expect(localStorage.getItem('chainbook.user')).toBeNull();
  });

  it('keeps a still-valid token', () => {
    localStorage.setItem('chainbook.token', jwt({ userId: 'u', email: 'e@x', exp: nowSec() + 3600 }));
    const auth = useAuthStore();
    auth.hydrate();
    expect(auth.isAuthenticated).toBe(true);
  });
});
