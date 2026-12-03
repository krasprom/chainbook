import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const getMock = vi.fn();
vi.mock('@/api/client', () => ({
  api: { get: (...args: unknown[]) => getMock(...args) },
  ApiHttpError: class ApiHttpError extends Error {
    constructor(message: string, readonly status: number, readonly body: unknown) { super(message); }
  },
}));

import { useSyncStatus, onSyncCompleted } from '../useSyncStatus';
import { ApiHttpError } from '@/api/client';

const synced = { status: 'synced', lastSyncedAt: null, wallets: [{ walletId: 'w1', status: 'synced', lastSyncedAt: null, errorMessage: null }] };
const syncing = { status: 'syncing', lastSyncedAt: null, wallets: [{ walletId: 'w1', status: 'syncing', lastSyncedAt: null, errorMessage: null }] };

describe('useSyncStatus polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getMock.mockReset();
    useSyncStatus().reset();
  });
  afterEach(() => {
    useSyncStatus().reset();
    vi.useRealTimers();
  });

  it('keeps a slow heartbeat while idle so a sync started elsewhere lights the pill', async () => {
    getMock.mockResolvedValue(synced);
    const s = useSyncStatus();
    await s.refreshOnce();
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(s.anySyncing.value).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(getMock).toHaveBeenCalledTimes(1);

    getMock.mockResolvedValue(syncing);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(s.anySyncing.value).toBe(true);

    // Active sync: back to the fast cadence.
    await vi.advanceTimersByTimeAsync(1_600);
    expect(getMock).toHaveBeenCalledTimes(3);
  });

  it('a sync that finished between two polls (never seen as syncing) still fires completion when lastSyncedAt advances', async () => {
    const done = vi.fn();
    onSyncCompleted(done);
    const at = (t: string) => ({ status: 'synced', lastSyncedAt: t, wallets: [{ walletId: 'w1', status: 'synced', lastSyncedAt: t, errorMessage: null }] });
    getMock.mockResolvedValue(at('2026-11-01T16:40:00Z'));
    const s = useSyncStatus();
    await s.refreshOnce();
    await s.refreshOnce();
    expect(done).not.toHaveBeenCalled();

    getMock.mockResolvedValue(at('2026-11-01T17:44:33Z'));
    await s.refreshOnce();
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith('w1', 'synced');

    // The classic syncing → synced transition fires exactly once, not twice.
    getMock.mockResolvedValue(syncing);
    await s.refreshOnce();
    getMock.mockResolvedValue(at('2026-11-01T18:00:00Z'));
    await s.refreshOnce();
    expect(done).toHaveBeenCalledTimes(2);
  });

  it('start() during the idle heartbeat switches to the fast cadence at once, not after the heartbeat elapses', async () => {
    getMock.mockResolvedValue(synced);
    const s = useSyncStatus();
    await s.refreshOnce();
    // 10 s into the 30 s heartbeat the user clicks Sync: the backend now reports syncing.
    await vi.advanceTimersByTimeAsync(10_000);
    getMock.mockResolvedValue(syncing);
    await s.start();
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(s.anySyncing.value).toBe(true);

    // A fast sync finishes right away; the next poll must come within the active interval.
    getMock.mockResolvedValue(synced);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(getMock).toHaveBeenCalledTimes(3);
    expect(s.anySyncing.value).toBe(false);
  });

  it('stops polling after reset() and after a 401', async () => {
    getMock.mockResolvedValue(synced);
    const s = useSyncStatus();
    await s.refreshOnce();
    s.reset();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getMock).toHaveBeenCalledTimes(1);

    getMock.mockRejectedValue(new ApiHttpError('Unauthorized', 401, null));
    await s.refreshOnce();
    expect(getMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getMock).toHaveBeenCalledTimes(2);
  });
});
