import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Contact } from '@/types/api';

// Mock the api singleton the same way dashboard-store.test.ts does. fetchAllPages
// only touches api.get, so that's all we need to stub.
const getMock = vi.fn();
vi.mock('@/api/client', () => ({
  api: { get: (...args: unknown[]) => getMock(...args) },
  ApiHttpError: class {},
}));

import { useContacts } from '../useContacts';

function makeContact(i: number): Contact {
  return {
    id: `c-${i}`,
    address: `addr-${i}`,
    additionalAddresses: [],
    label: `Contact ${i}`,
    note: null,
    internal: false,
    isSuspicious: false,
    isBlocked: false,
    categoryId: null,
  };
}

beforeEach(() => {
  getMock.mockReset();
});

describe('useContacts.fetchAllPages', () => {
  it('walks every page (100 + 100 + 50 = 250), not just the first', async () => {
    const total = 250;
    // Drive the mock off the `offset` query param so it mirrors the real server:
    // 100 rows per page until the tail (50), each carrying the full total.
    getMock.mockImplementation((_path: string, opts: { query: { limit: number; offset: number } }) => {
      const { offset } = opts.query;
      const data = Array.from(
        { length: Math.min(100, Math.max(0, total - offset)) },
        (_, i) => makeContact(offset + i),
      );
      return Promise.resolve({ data, total });
    });

    const all = await useContacts().fetchAllPages();

    expect(all).toHaveLength(250);
    expect(getMock).toHaveBeenCalledTimes(3);
    // Offsets requested in order.
    expect(getMock.mock.calls.map((c) => c[1].query.offset)).toEqual([0, 100, 200]);
    // No duplicates / gaps — ids are the contiguous 0..249.
    expect(all.map((c) => c.id)).toEqual(Array.from({ length: 250 }, (_, i) => `c-${i}`));
  });

  it('stops on an exact page boundary without an extra empty request', async () => {
    const total = 200;
    getMock.mockImplementation((_path: string, opts: { query: { limit: number; offset: number } }) => {
      const { offset } = opts.query;
      const data = Array.from(
        { length: Math.min(100, Math.max(0, total - offset)) },
        (_, i) => makeContact(offset + i),
      );
      return Promise.resolve({ data, total });
    });

    const all = await useContacts().fetchAllPages();

    expect(all).toHaveLength(200);
    // 2 pages of 100 reach total exactly — the `all.length >= total` guard must
    // stop here, NOT fire a 3rd (empty) request.
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it('handles a single short page (fewer than one page total)', async () => {
    getMock.mockResolvedValue({ data: [makeContact(0), makeContact(1)], total: 2 });

    const all = await useContacts().fetchAllPages();

    expect(all).toHaveLength(2);
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});
