import { describe, it, expect } from 'vitest';
import { renderLogEvent, type LogEvent } from '../src/services/activity-log.js';

const ALL_EVENTS: LogEvent[] = [
  { kind: 'sync_started', wallet: 'Main wallet' },
  { kind: 'sync_completed', transfersFound: 120, newTransfers: 8 },
  { kind: 'sync_failed', reason: 'internal' },
  { kind: 'provider_rate_limited', provider: 'prices', droppedCount: 3 },
  { kind: 'provider_rate_limited', provider: 'history', droppedCount: 0 },
  { kind: 'provider_unavailable', provider: 'history' },
  { kind: 'provider_unavailable', provider: 'prices' },
  { kind: 'defi_unavailable', protocol: 'Kamino' },
  { kind: 'drift_detected', driftSol: 0.12 },
  { kind: 'prices_missing', count: 5 },
  { kind: 'validator_sync_completed', epochsProcessed: 12, newTransfers: 30 },
  { kind: 'validator_epoch_retry', epoch: 1050 },
  { kind: 'validator_epoch_unreconciled', epoch: 1050, amountSol: -0.0421 },
];

describe('renderLogEvent', () => {
  it('maps each event to a level + message', () => {
    expect(renderLogEvent({ kind: 'sync_completed', transfersFound: 120, newTransfers: 8 }))
      .toEqual({
        level: 'info',
        eventKind: 'sync_completed',
        message: 'Sync finished — 120 transfers scanned, 8 new',
      });
    expect(renderLogEvent({ kind: 'provider_rate_limited', provider: 'prices', droppedCount: 3 }).message)
      .toBe('Price data provider was rate-limited; 3 prices will retry on next sync');
    expect(renderLogEvent({ kind: 'provider_rate_limited', provider: 'history', droppedCount: 0 }).message)
      .toBe('Transaction history provider was rate-limited; sync will resume on next run');
    expect(renderLogEvent({ kind: 'sync_failed', reason: 'internal' }).level).toBe('error');
    expect(renderLogEvent({ kind: 'validator_epoch_retry', epoch: 1050 }).message)
      .toBe('Epoch 1050: validator statistics not yet available; will retry on next sync');
  });

  it('NEVER leaks a vendor brand or secret-shaped string in any message', () => {
    const banned = [/helius/i, /defillama/i, /llama\.fi/i, /helius\.xyz/i, /api[_-]?key/i, /bearer /i, /trillium/i];
    for (const ev of ALL_EVENTS) {
      const { message } = renderLogEvent(ev);
      for (const re of banned) {
        expect(re.test(message), `"${message}" matched ${re}`).toBe(false);
      }
    }
  });

  it('uses the protocol name for DeFi (public in the UI)', () => {
    expect(renderLogEvent({ kind: 'defi_unavailable', protocol: 'Kamino' }).message)
      .toBe('Kamino positions could not be loaded this time');
  });
});
