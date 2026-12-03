// Client-facing activity log dictionary. Events are a typed discriminated union;
// renderLogEvent turns each into a sanitized { level, message } built from a
// template — never from a raw error/URL/key — so vendor brands and secrets
// cannot leak by construction.
//
// Provider role → vendor (for support, NOT shown to clients):
//   history = Helius (wallet history / RPC)
//   prices  = DefiLlama (historical / current prices)
// DeFi protocol names are intentionally shown — they're already public in the UI.

export type ProviderRole = 'history' | 'prices';
export type SafeReason = 'rate_limited' | 'provider_unavailable' | 'internal';
export type LogLevel = 'info' | 'warn' | 'error';

export type LogEvent =
  | { kind: 'sync_started'; wallet: string }
  | { kind: 'sync_completed'; transfersFound: number; newTransfers: number }
  | { kind: 'sync_failed'; reason: SafeReason }
  | { kind: 'provider_rate_limited'; provider: ProviderRole; droppedCount: number }
  | { kind: 'provider_unavailable'; provider: ProviderRole }
  | { kind: 'defi_unavailable'; protocol: 'Kamino' | 'Meteora' | 'Jupiter' }
  | { kind: 'drift_detected'; driftSol: number }
  | { kind: 'prices_missing'; count: number }
  | { kind: 'validator_sync_completed'; epochsProcessed: number; newTransfers: number }
  | { kind: 'validator_epoch_retry'; epoch: number }
  | { kind: 'validator_epoch_unreconciled'; epoch: number; amountSol: number };

const ROLE_LABEL: Record<ProviderRole, string> = {
  history: 'Transaction history provider',
  prices: 'Price data provider',
};

export function renderLogEvent(event: LogEvent): {
  level: LogLevel;
  eventKind: string;
  message: string;
} {
  switch (event.kind) {
    case 'sync_started':
      return { level: 'info', eventKind: event.kind, message: `Sync started for wallet ${event.wallet}` };
    case 'sync_completed':
      return {
        level: 'info',
        eventKind: event.kind,
        message: `Sync finished — ${event.transfersFound} transfers scanned, ${event.newTransfers} new`,
      };
    case 'sync_failed':
      return { level: 'error', eventKind: event.kind, message: `Sync could not complete (${event.reason})` };
    case 'provider_rate_limited':
      return {
        level: 'warn',
        eventKind: event.kind,
        message:
          event.provider === 'prices'
            ? `${ROLE_LABEL.prices} was rate-limited; ${event.droppedCount} prices will retry on next sync`
            : `${ROLE_LABEL.history} was rate-limited; sync will resume on next run`,
      };
    case 'provider_unavailable':
      return {
        level: event.provider === 'history' ? 'error' : 'warn',
        eventKind: event.kind,
        message:
          event.provider === 'history'
            ? `${ROLE_LABEL.history} is temporarily unavailable`
            : `${ROLE_LABEL.prices} is temporarily unavailable; some prices are missing`,
      };
    case 'defi_unavailable':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `${event.protocol} positions could not be loaded this time`,
      };
    case 'drift_detected':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `Reconstructed balance differs from on-chain by ${event.driftSol} SOL — a resync may help`,
      };
    case 'prices_missing':
      return {
        level: 'warn',
        eventKind: event.kind,
        message: `${event.count} transfers have no price yet — they will retry on the next sync`,
      };
    case 'validator_sync_completed':
      return { level: 'info', eventKind: event.kind, message: `Validator sync finished — ${event.epochsProcessed} epochs processed, ${event.newTransfers} new rows` };
    case 'validator_epoch_retry':
      return { level: 'warn', eventKind: event.kind, message: `Epoch ${event.epoch}: validator statistics not yet available; will retry on next sync` };
    case 'validator_epoch_unreconciled':
      return { level: 'warn', eventKind: event.kind, message: `Epoch ${event.epoch}: ${event.amountSol.toFixed(4)} SOL could not be matched to transactions — use “Find transactions” on that row` };
  }
}

import { lt } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { appLogs } from '../db/schema.js';

// Module-level insert counter drives the lazy retention sweep — every Nth write
// (APP_LOGS_SWEEP_EVERY, default 100) deletes rows past the retention window.
// No cron/background timer; the sweep piggybacks on write traffic.
let insertCount = 0;

/** Test seam — reset the counter between cases. */
export function _resetLogInsertCounterForTests(): void {
  insertCount = 0;
}

export async function clientLog(
  userId: string,
  walletId: string | null,
  event: LogEvent,
  context?: Record<string, unknown>,
): Promise<void> {
  const { level, eventKind, message } = renderLogEvent(event);
  try {
    const db = getDb();
    await db.insert(appLogs).values({
      userId,
      walletId,
      level,
      eventKind,
      message,
      context: context ?? null,
    });
    insertCount += 1;
    const sweepEvery = Number(process.env['APP_LOGS_SWEEP_EVERY'] ?? 100);
    if (insertCount % sweepEvery === 0) {
      const days = Number(process.env['APP_LOGS_RETENTION_DAYS'] ?? 30);
      const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
      await db.delete(appLogs).where(lt(appLogs.createdAt, cutoff));
    }
  } catch {
    // Best-effort: logging must never break a sync.
  }
}
