import { api } from './client';
import type { KdfParams } from '@/lib/label-crypto';

export interface LabelEncryptionState {
  enabled: boolean;
  wrappedPass?: string; wrappedRecovery?: string;
  saltPass?: string; saltRecovery?: string;
  kdfParams?: KdfParams; verifier?: string;
}
export interface EncLabel { type: 'wallet' | 'contact'; id: string; enc: string }
export interface PlainLabel { type: 'wallet' | 'contact'; id: string; plaintext: string }

export interface EnablePayload {
  wrappedPass: string; wrappedRecovery: string; saltPass: string; saltRecovery: string;
  kdfParams: KdfParams; verifier: string; labels: EncLabel[];
}
export interface PassphrasePayload { wrappedPass: string; saltPass: string; kdfParams: KdfParams; verifier: string }

export const labelEncryptionApi = {
  get: () => api.get<LabelEncryptionState>('/api/label-encryption'),
  enable: (p: EnablePayload) => api.post<{ ok: true }>('/api/label-encryption/enable', p),
  disable: (labels: PlainLabel[]) => api.post<{ ok: true }>('/api/label-encryption/disable', { labels }),
  updatePassphrase: (p: PassphrasePayload) => api.post<{ ok: true }>('/api/label-encryption/passphrase', p),
};
