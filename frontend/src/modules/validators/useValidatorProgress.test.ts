import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

vi.mock('./api', () => ({ fetchProgress: vi.fn() }));
const byWallet = ref(new Map<string, { walletId: string; status: 'syncing' | 'synced' | 'error' }>());
vi.mock('@/composables/useSyncStatus', () => ({ useSyncStatus: () => ({ byWallet }) }));

import { fetchProgress, type ValidatorProgress } from './api';
import { PROGRESS_POLL_MS, progressLabel, useValidatorProgress } from './useValidatorProgress';

const progress = vi.mocked(fetchProgress);
const p = (over: Partial<ValidatorProgress> = {}): ValidatorProgress =>
  ({ firstEpoch: 334, lastClosed: 1071, total: 738, terminal: 540, lowestTerminal: 334, highestTerminal: 873, partial: 2, pending: 1, phase: null, ...over });

describe('progressLabel', () => {
  it('while syncing: current epoch over the last closed one and a percentage of the range', () => {
    expect(progressLabel(p({ phase: 'epoch:873' }), true)).toBe('syncing · epoch 873 / 1071 · 73 %');
  });
  it('while syncing before the first epoch is known', () => {
    expect(progressLabel(p({ firstEpoch: null, total: null, terminal: 0, lowestTerminal: null, highestTerminal: null }), true)).toBe('syncing · queued');
  });
  it('idle: the processed range with partial and pending counts', () => {
    expect(progressLabel(p(), false)).toBe('epochs 334–873, 2 partial, 1 pending');
    expect(progressLabel(p({ partial: 0, pending: 0 }), false)).toBe('epochs 334–873');
    expect(progressLabel(p({ terminal: 0, lowestTerminal: null, highestTerminal: null, partial: 0, pending: 0 }), false)).toBe('no epochs yet');
  });
  it('names the running phase: the epoch being processed, or the pre-epoch discovery step', () => {
    expect(progressLabel(p({ phase: 'epoch:874' }), true)).toBe('syncing · epoch 874 / 1071 · 73 %');
    expect(progressLabel(p({ phase: 'token-accounts' }), true)).toBe('syncing · token accounts · 73 %');
    expect(progressLabel(p({ phase: 'mev-backfill' }), true)).toBe('syncing · MEV claims · 73 %');
    expect(progressLabel(p({ phase: 'cross-reference' }), true)).toBe('syncing · cross-referencing wallets · 73 %');
    expect(progressLabel(p({ phase: 'withdrawals' }), true)).toBe('syncing · withdrawals · 73 %');
    expect(progressLabel(p({ phase: null }), true)).toBe('syncing · queued · 73 %');
    expect(progressLabel(p({ phase: 'token-accounts', firstEpoch: null, total: null }), true)).toBe('syncing · token accounts');
    expect(progressLabel(p({ phase: 'first-epoch', firstEpoch: null, total: null }), true)).toBe('syncing · finding the first epoch');
  });

  it('never shows more than 100 % (a range that shrank after the first epoch moved)', () => {
    expect(progressLabel(p({ total: 500, terminal: 540, phase: 'epoch:873' }), true)).toBe('syncing · epoch 873 / 1071 · 100 %');
  });
});

describe('useValidatorProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    progress.mockReset().mockResolvedValue(p());
    byWallet.value = new Map();
  });
  afterEach(() => vi.useRealTimers());

  it('fetches once on start, polls while one of the bundle wallets is syncing, and refetches once when it stops', async () => {
    const vp = useValidatorProgress(() => [{ id: 'v1', walletIds: ['w-vote', 'w-ident'] }]);
    vp.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(vp.labelFor('v1')).toBe('epochs 334–873, 2 partial, 1 pending');

    // The flip itself fetches once (fresh counts), then the poll chain adds one per interval.
    byWallet.value = new Map([['w-ident', { walletId: 'w-ident', status: 'syncing' }]]);
    await nextTick();
    expect(vp.labelFor('v1')).toBe('syncing · queued · 73 %');
    await vi.advanceTimersByTimeAsync(PROGRESS_POLL_MS * 2);
    expect(progress).toHaveBeenCalledTimes(4);

    byWallet.value = new Map([['w-ident', { walletId: 'w-ident', status: 'synced' }]]);
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toHaveBeenCalledTimes(5);
    expect(vp.labelFor('v1')).toBe('epochs 334–873, 2 partial, 1 pending');
    await vi.advanceTimersByTimeAsync(PROGRESS_POLL_MS * 3);
    expect(progress).toHaveBeenCalledTimes(5);
    vp.stop();
  });

  it('stop ends the polling', async () => {
    byWallet.value = new Map([['w-vote', { walletId: 'w-vote', status: 'syncing' }]]);
    const vp = useValidatorProgress(() => [{ id: 'v1', walletIds: ['w-vote'] }]);
    vp.start();
    await vi.advanceTimersByTimeAsync(PROGRESS_POLL_MS);
    const n = progress.mock.calls.length;
    vp.stop();
    await vi.advanceTimersByTimeAsync(PROGRESS_POLL_MS * 3);
    expect(progress).toHaveBeenCalledTimes(n);
  });

  it('a failed fetch keeps the last label', async () => {
    const vp = useValidatorProgress(() => [{ id: 'v1', walletIds: ['w-vote'] }]);
    vp.start();
    await vi.advanceTimersByTimeAsync(0);
    progress.mockRejectedValue(new Error('500'));
    byWallet.value = new Map([['w-vote', { walletId: 'w-vote', status: 'syncing' }]]);
    await nextTick();
    await vi.advanceTimersByTimeAsync(PROGRESS_POLL_MS);
    expect(vp.labelFor('v1')).toBe('syncing · queued · 73 %');
    vp.stop();
  });
});
