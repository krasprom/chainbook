import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('./api', () => ({ startScan: vi.fn(), scanStatus: vi.fn() }));
const fetchPage = vi.fn();
vi.mock('@/stores/transfers', () => ({ useTransfersStore: () => ({ fetchPage }) }));

import { scanStatus, startScan } from './api';
import { POLL_INTERVAL_MS, useValidatorScans } from './useValidatorScans';

const start = vi.mocked(startScan);
const status = vi.mocked(scanStatus);

describe('useValidatorScans', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    start.mockReset().mockResolvedValue({ status: 'running' });
    status.mockReset();
    fetchPage.mockReset();
    useValidatorScans().reset();
  });
  afterEach(() => vi.useRealTimers());

  it('start marks running, polls to done and refreshes ledger once', async () => {
    status.mockResolvedValueOnce({ status: 'running' }).mockResolvedValueOnce({ status: 'done', inserted: 4 });
    const s = useValidatorScans();
    await s.start('v', 5, 'vote');
    expect(s.stateFor('v', 5, 'vote')?.status).toBe('running');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    expect(s.stateFor('v', 5, 'vote')).toEqual({ status: 'done', message: '4 transactions found' });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('second start for the same key does not spawn a second loop', async () => {
    status.mockResolvedValue({ status: 'running' });
    const s = useValidatorScans();
    await s.start('v', 5, 'vote');
    await s.start('v', 5, 'vote');
    expect(start).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('server error status becomes error', async () => {
    status.mockResolvedValueOnce({ status: 'error', error: 'boom' });
    const s = useValidatorScans();
    await s.start('v', 5, 'identity');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(s.stateFor('v', 5, 'identity')).toEqual({ status: 'error', message: 'boom' });
  });

  it('tolerates two poll errors, a success resets the streak, three consecutive fail', async () => {
    status.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce({ status: 'running' });
    status.mockRejectedValue(new Error('x'));
    const s = useValidatorScans();
    await s.start('v', 6, 'vote');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    expect(s.stateFor('v', 6, 'vote')?.status).toBe('running');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 1);
    expect(s.stateFor('v', 6, 'vote')?.status).toBe('running');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(s.stateFor('v', 6, 'vote')?.status).toBe('error');
  });

  it('a failed start reports error', async () => {
    start.mockRejectedValueOnce(new Error('nope'));
    const s = useValidatorScans();
    await s.start('v', 7, 'vote');
    expect(s.stateFor('v', 7, 'vote')).toEqual({ status: 'error', message: 'Scan failed' });
  });
});
