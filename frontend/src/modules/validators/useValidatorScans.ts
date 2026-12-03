import { reactive } from 'vue';
import { ApiHttpError } from '@/api/client';
import { useTransfersStore } from '@/stores/transfers';
import { scanStatus, startScan } from './api';

export interface ScanState {
  status: 'running' | 'done' | 'error';
  message: string;
}

const MAX_POLLS = 400;
const MAX_POLL_ERRORS = 3;
export const POLL_INTERVAL_MS = 3000;

// Module-level so a poll loop outlives the menu component that started it.
const scans = reactive(new Map<string, ScanState>());

export const scanKey = (validatorId: string, epoch: number, wallet: 'vote' | 'identity'): string =>
  `${validatorId}:${epoch}:${wallet}`;

function describe(err: unknown): string {
  if (err instanceof ApiHttpError) {
    const code = err.body?.error;
    if (err.status === 409 || code === 'scan_in_progress') return 'A scan for this epoch is already running';
    if (err.status === 404 || code === 'epoch_not_processed') return 'This epoch is not processed yet';
    if (code === 'validator_requires_plan') return 'Validator accounting is not active on your plan';
  }
  return 'Scan failed';
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function poll(key: string, validatorId: string, epoch: number, wallet: 'vote' | 'identity'): Promise<void> {
  let errors = 0;
  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(POLL_INTERVAL_MS);
    try {
      const s = await scanStatus(validatorId, epoch, wallet);
      errors = 0;
      if (s.status === 'done') {
        scans.set(key, { status: 'done', message: `${s.inserted ?? 0} transactions found` });
        void useTransfersStore().fetchPage();
        return;
      }
      if (s.status === 'error') {
        scans.set(key, { status: 'error', message: s.error ?? 'Scan failed' });
        return;
      }
    } catch {
      if (++errors >= MAX_POLL_ERRORS) {
        scans.set(key, { status: 'error', message: 'Lost contact with the scan — check back later' });
        return;
      }
    }
  }
  scans.set(key, { status: 'error', message: 'Scan is taking long — check back later' });
}

/** Starts a scan unless one is already tracked as running for the same key. */
async function start(validatorId: string, epoch: number, wallet: 'vote' | 'identity'): Promise<void> {
  const key = scanKey(validatorId, epoch, wallet);
  if (scans.get(key)?.status === 'running') return;
  scans.set(key, { status: 'running', message: '' });
  try {
    await startScan(validatorId, epoch, wallet);
  } catch (err) {
    scans.set(key, { status: 'error', message: describe(err) });
    return;
  }
  void poll(key, validatorId, epoch, wallet);
}

function stateFor(validatorId: string, epoch: number, wallet: 'vote' | 'identity'): ScanState | undefined {
  return scans.get(scanKey(validatorId, epoch, wallet));
}

function reset(): void {
  scans.clear();
}

export function useValidatorScans() {
  return { start, stateFor, reset, describe };
}
