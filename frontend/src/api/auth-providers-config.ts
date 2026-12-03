/**
 * Asks the backend which third-party identity buttons should render.
 * Cached per page load — providers don't change at runtime.
 */
import { api } from './client';

export interface ProvidersConfig {
  google: boolean;
  github: boolean;
}

let cached: Promise<ProvidersConfig> | null = null;

export function fetchProviders(): Promise<ProvidersConfig> {
  if (!cached) {
    cached = api
      .get<ProvidersConfig>('/api/auth/providers')
      .catch(() => ({ google: false, github: false }));
  }
  return cached;
}
