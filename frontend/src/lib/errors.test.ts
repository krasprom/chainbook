import { describe, it, expect } from 'vitest';
import { ApiHttpError } from '@/api/client';
import { getWalletImportErrorMessage } from './errors';

const err = (status: number, body: Record<string, unknown>) => new ApiHttpError('x', status, body as never);

describe('getWalletImportErrorMessage — validators', () => {
  it('plan-gated, exists, and dialog-flow codes', () => {
    expect(getWalletImportErrorMessage(err(422, { error: 'validator_requires_plan' }))).toMatch(/validator/i);
    expect(getWalletImportErrorMessage(err(409, { error: 'wallet_exists' }))).toMatch(/already/i);
    expect(getWalletImportErrorMessage(err(422, { error: 'wallet_is_validator' }))).toBeNull();
  });
});
