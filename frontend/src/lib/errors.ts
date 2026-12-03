import { ApiHttpError } from '@/api/client';

/**
 * Pull a human-readable message out of any thrown value. Order:
 *   1. Backend's structured `error` field (ApiHttpError.message).
 *   2. Standard Error message.
 *   3. Generic fallback.
 *
 * Used by views and composables instead of the repeated
 *   `err instanceof ApiHttpError ? err.message : 'Failed to …'`
 * pattern.
 */
export function getErrorMessage(err: unknown, fallback = 'Unexpected error, please retry'): string {
  if (err instanceof ApiHttpError) return err.message;
  if (err instanceof Error) return err.message;
  return fallback;
}

interface WalletGuardBody {
  error: string;
  reason?: 'validator' | 'high_frequency';
  details?: { txCount?: number; spanSeconds?: number };
}

function humanizeSpanSeconds(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m === 0 ? `${h}h` : `${h}h ${m}min`;
}

/**
 * Friendly message for POST /api/wallets refusals (preflight guard).
 * Returns null when the error is unrelated — caller should fall back to
 * `getErrorMessage(err, …)`.
 */
export function getWalletImportErrorMessage(err: unknown): string | null {
  if (!(err instanceof ApiHttpError)) return null;
  if (err.status === 503 && err.body?.error === 'wallet_check_unavailable') {
    return "Couldn't verify the wallet right now (network issue). Try again in a minute.";
  }
  if (err.status === 409 && err.body?.error === 'wallet_exists') {
    return 'One of this validator’s addresses is already tracked as a regular wallet. Remove it first, then add the validator.';
  }
  if (err.status === 422 && err.body?.error === 'validator_requires_plan') {
    return 'This is a Solana validator account. Validator accounting is a paid module — contact support to enable it.';
  }
  // wallet_is_validator → the caller opens the "Add as validator?" dialog.
  if (err.status === 422 && err.body?.error === 'wallet_is_validator') return null;
  if (err.status !== 422 || err.body?.error !== 'wallet_ineligible') return null;
  const body = err.body as unknown as WalletGuardBody;
  switch (body.reason) {
    case 'high_frequency': {
      const tx = body.details?.txCount ?? 1000;
      const span = body.details?.spanSeconds;
      const window = typeof span === 'number' ? humanizeSpanSeconds(span) : 'a short window';
      return `This wallet had ${tx} transactions in ${window}. Chainbook is designed for personal accounting, not high-frequency trading wallets.`;
    }
    default:
      return "This wallet can't be imported into Chainbook.";
  }
}
