import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, getToken, setToken, isTokenExpired } from '@/api/client';
import type { AuthResponse, UserPublic } from '@/types/api';

const USER_KEY = 'chainbook.user';

export const useAuthStore = defineStore('auth', () => {
  const user = ref<UserPublic | null>(null);
  const token = ref<string | null>(null);
  const hydrated = ref(false);

  function hydrate(): void {
    if (hydrated.value) return;
    const t = getToken();
    if (t && !isTokenExpired(t)) {
      token.value = t;
      const cached = localStorage.getItem(USER_KEY);
      if (cached) {
        try {
          user.value = JSON.parse(cached) as UserPublic;
        } catch {
          /* ignore */
        }
      }
    } else if (t) {
      // Stale/expired token left in storage — purge it so the app doesn't
      // enter a half-authenticated state (which renders the onboarding wizard
      // against an empty, errored dataset). The router then sends us to /login.
      setToken(null);
      localStorage.removeItem(USER_KEY);
    }
    hydrated.value = true;
  }

  async function login(email: string, password: string): Promise<void> {
    const res = await api.post<AuthResponse>('/api/auth/login', { email, password });
    persist(res);
  }

  async function register(email: string, password: string, name: string): Promise<void> {
    const res = await api.post<AuthResponse>('/api/auth/register', { email, password, name });
    persist(res);
  }

  /** Persist credentials returned by an external provider (Google / wallet). */
  function adoptSession(res: AuthResponse): void {
    persist(res);
  }

  /** Replace the cached user payload after a profile edit. */
  function setUser(next: UserPublic): void {
    user.value = next;
    localStorage.setItem(USER_KEY, JSON.stringify(next));
  }

  /** Adopt a freshly reissued JWT. The backend bumps the user's token_version
   *  on a password/email change (revoking old tokens) and returns a new token;
   *  we must swap it in or the next request 401s and logs the user out. */
  function applyToken(next: string): void {
    setToken(next);
    token.value = next;
  }

  function persist(res: AuthResponse): void {
    setToken(res.token);
    localStorage.setItem(USER_KEY, JSON.stringify(res.user));
    token.value = res.token;
    user.value = res.user;
  }

  function logout(): void {
    setToken(null);
    localStorage.removeItem(USER_KEY);
    token.value = null;
    user.value = null;
  }

  /** Refresh the cached user (incl. module features) — login responses don't carry features. */
  async function refreshMe(): Promise<void> {
    if (!token.value) return;
    const tokenAtStart = token.value;
    const userIdAtStart = user.value?.id;
    const res = await api.get<{ user: UserPublic }>('/api/auth/me');
    if (token.value !== tokenAtStart || (userIdAtStart && user.value?.id !== userIdAtStart)) return;
    localStorage.setItem(USER_KEY, JSON.stringify(res.user));
    user.value = res.user;
  }

  function hasFeature(f: string): boolean {
    return user.value?.features?.includes(f) ?? false;
  }

  const isAuthenticated = computed(() => Boolean(token.value));

  return {
    user,
    token,
    hydrate,
    login,
    register,
    adoptSession,
    setUser,
    applyToken,
    logout,
    refreshMe,
    hasFeature,
    isAuthenticated,
  };
});
