import { describe, it, expect } from 'vitest';
import { abbreviateLabel } from '../wallet-colors';

describe('abbreviateLabel', () => {
  it('initials a multi-word label', () => {
    expect(abbreviateLabel('Main wallet')).toBe('MW');
    expect(abbreviateLabel('Cold storage')).toBe('CS');
  });

  it('takes the first two letters of a single word', () => {
    expect(abbreviateLabel('kolibrio')).toBe('KO');
  });

  it('splits on space / underscore / dash / slash', () => {
    expect(abbreviateLabel('cold_storage')).toBe('CS');
    expect(abbreviateLabel('cold-storage')).toBe('CS');
  });

  it('returns an em-dash for empty / nullish', () => {
    expect(abbreviateLabel('')).toBe('—');
    expect(abbreviateLabel(null)).toBe('—');
    expect(abbreviateLabel(undefined)).toBe('—');
  });

  // Regression: an encrypted/locked label renders as the "🔒 …" placeholder.
  // Abbreviating it must show a clean lock, never a chopped-surrogate "�".
  it('shows a clean lock for the encrypted placeholder (no mangled surrogate)', () => {
    expect(abbreviateLabel('🔒 7xKf…4f91')).toBe('🔒');
    expect(abbreviateLabel('🔒 Encrypted')).toBe('🔒');
  });

  // A genuine emoji in a real label must slice by code point, not UTF-16 unit.
  it('slices emoji labels by code point (no broken surrogate)', () => {
    expect(abbreviateLabel('🚀rocket')).toBe('🚀R');
    expect(abbreviateLabel('🚀 rocket fund')).toBe('🚀RF');
  });
});
