/** Lightweight typed fetch wrapper. Reads JWT from auth store on each call. */
import type { ApiError } from '@/types/api';

const TOKEN_KEY = 'chainbook.token';
const USER_KEY = 'chainbook.user'; // mirrors stores/auth.ts — cleared on session expiry

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  try {
    return JSON.parse(atob(b64 + pad)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** True when a JWT is malformed or its `exp` claim is in the past. A token with
 *  no `exp` is treated as not-expired — the server stays the final judge. Used
 *  on boot so a stale token can't keep the SPA in a half-authenticated state. */
export function isTokenExpired(token: string): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload) return true;
  const exp = payload['exp'];
  if (typeof exp !== 'number') return false;
  return exp * 1000 <= Date.now();
}

let sessionExpiring = false;

// A 401 on a request we authenticated means the JWT is stale/expired and there
// is no refresh flow — clear the session and bounce to /login rather than
// leaving the SPA half-authenticated (which renders the onboarding wizard
// against an empty, errored dataset). The flag dedups the burst of 401s that
// fire when several endpoints load at once.
function onSessionExpired(): void {
  if (sessionExpiring) return;
  sessionExpiring = true;
  setToken(null);
  localStorage.removeItem(USER_KEY);
  const next = encodeURIComponent(window.location.pathname + window.location.search);
  window.location.assign(`/login?next=${next}`);
}

export class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: ApiError | null,
  ) {
    super(message);
    this.name = 'ApiHttpError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const url = new URL(path, window.location.origin);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(url.toString(), {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  if (res.status === 204) return undefined as T;

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!res.ok) {
    // Stale/expired user token → log out and redirect. Auth/admin endpoints
    // manage their own 401s (bad credentials, separate admin token).
    if (
      res.status === 401 &&
      token &&
      !path.startsWith('/api/auth/') &&
      !path.startsWith('/api/admin/')
    ) {
      onSessionExpired();
    }
    const apiBody = (body && typeof body === 'object' ? body : null) as ApiError | null;
    throw new ApiHttpError(
      apiBody?.error ?? `HTTP ${res.status}`,
      res.status,
      apiBody,
    );
  }

  return body as T;
}

export const api = {
  get: <T>(path: string, opts?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...opts, method: 'GET' }),
  post: <T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...opts, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...opts, method: 'PUT', body }),
  delete: <T = void>(path: string, opts?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...opts, method: 'DELETE' }),
};
