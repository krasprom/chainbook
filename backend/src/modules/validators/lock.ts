import { withUserLock } from '../../lib/user-lock.js';

/** Serialises every writer of one validator's epoch state (sync + Find-transactions) in this process. */
export function withValidatorLock<T>(validatorId: string, fn: () => Promise<T>): Promise<T> {
  return withUserLock(`validator:${validatorId}`, fn);
}
