import { ref } from 'vue';
import { api } from '@/api/client';

// Server-side capability flags exposed by /api/health. Static per server
// boot (a deploy with a different env can flip them, but only at restart
// time), so a single probe on app mount is enough — no need to refetch.
//
// Module-level singleton so every consumer (TransferActionsMenu, future
// settings UI, …) shares the same state and the probe fires exactly once
// across the SPA lifetime.

export interface ServerCapabilities {
  /** True iff backend has an ANTHROPIC_API_KEY — drives the "Explain" UI. */
  aiExplain: boolean;
}

interface HealthResponse {
  status: string;
  timestamp: string;
  capabilities?: Partial<ServerCapabilities>;
}

// Conservative defaults — assume optional features OFF until the probe
// returns. Means a brief flicker where "Explain" is hidden on cold load;
// preferable to flashing a menu item that 503s on click.
const capabilities = ref<ServerCapabilities>({ aiExplain: false });
let initStarted = false;
let initPromise: Promise<void> | null = null;

async function init(): Promise<void> {
  try {
    const r = await api.get<HealthResponse>('/api/health');
    capabilities.value = {
      aiExplain: Boolean(r.capabilities?.aiExplain),
    };
  } catch {
    // Health probe failure: keep conservative defaults. Auth-required
    // endpoints will surface real failures on their own loops.
  }
}

export function useCapabilities() {
  if (!initStarted) {
    initStarted = true;
    initPromise = init();
  }
  return { capabilities, ready: initPromise };
}
