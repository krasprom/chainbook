/**
 * Loads Google Identity Services (GIS) on demand and exposes a small typed
 * surface for the prompt flow.
 *
 * GOOGLE_CLIENT_ID is read from VITE_GOOGLE_CLIENT_ID.
 */

interface GoogleCredentialResponse {
  credential: string;
  select_by: string;
}

interface GoogleAccountsId {
  initialize(opts: {
    client_id: string;
    callback: (resp: GoogleCredentialResponse) => void;
    auto_select?: boolean;
    cancel_on_tap_outside?: boolean;
  }): void;
  prompt(): void;
  renderButton(parent: HTMLElement, opts: Record<string, unknown>): void;
  disableAutoSelect(): void;
}

declare global {
  interface Window {
    google?: { accounts: { id: GoogleAccountsId } };
  }
}

let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    if (window.google?.accounts?.id) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Google Identity Services'));
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function googleClientId(): string {
  return import.meta.env['VITE_GOOGLE_CLIENT_ID'] ?? '';
}

export function googleConfigured(): boolean {
  return Boolean(googleClientId());
}

/**
 * Render the official Google sign-in button into `target`. Resolves with the
 * id_token credential when the user completes the flow.
 */
export async function renderGoogleButton(target: HTMLElement): Promise<string> {
  await loadScript();
  const clientId = googleClientId();
  if (!clientId) throw new Error('VITE_GOOGLE_CLIENT_ID is not configured');
  return new Promise<string>((resolve, reject) => {
    const gsi = window.google?.accounts.id;
    if (!gsi) {
      reject(new Error('Google Identity Services failed to initialise'));
      return;
    }
    gsi.initialize({
      client_id: clientId,
      callback: (resp) => {
        if (resp.credential) resolve(resp.credential);
        else reject(new Error('No credential returned from Google'));
      },
      cancel_on_tap_outside: true,
    });
    // GSI's renderButton accepts a fixed pixel width (max 400). Measure the
    // slot the caller gave us so the button stretches to match the
    // surrounding form-card column, capped at the Google maximum.
    const slotWidth = Math.min(400, Math.max(240, target.clientWidth || 360));
    gsi.renderButton(target, {
      theme: 'outline',
      size: 'large',
      width: slotWidth,
      text: 'continue_with',
    });
  });
}
