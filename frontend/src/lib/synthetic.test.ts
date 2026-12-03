import { describe, it, expect } from 'vitest';
import { isSyntheticSignature, syntheticEpoch } from './synthetic';

describe('synthetic signature helpers', () => {
  it('recognises epoch rows and extracts the epoch', () => {
    expect(isSyntheticSignature('epoch:1050:BLOCK_REWARD:6xWL')).toBe(true);
    expect(syntheticEpoch('epoch:1050:BLOCK_REWARD:6xWL')).toBe(1050);
    expect(isSyntheticSignature('5KqWb…')).toBe(false);
    expect(syntheticEpoch('5KqWb…')).toBeNull();
  });
});
