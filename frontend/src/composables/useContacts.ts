import { ref, onScopeDispose } from 'vue';
import { api } from '@/api/client';
import { useLabelCrypto, onLabelsUnlocked } from './useLabelCrypto';
import type { Contact } from '@/types/api';

interface ContactsListResponse {
  data: Contact[];
  total: number;
}

export function useContacts() {
  const contacts = ref<Contact[]>([]);
  const total = ref(0);
  const loading = ref(false);
  const error = ref<string | null>(null);

  // Re-prime this instance's already-loaded contact labels when the DEK becomes
  // available (login-then-Unlock): they were fetched while locked (primeLabels
  // was a no-op with dek=null), so they'd otherwise stay "🔒 Encrypted".
  // useContacts is factory-shaped (a fresh instance per call), so unsubscribe on
  // scope dispose to keep handlers from accumulating across re-mounts.
  const offUnlocked = onLabelsUnlocked(() => {
    void useLabelCrypto().primeLabels(contacts.value.map((c) => c.label));
  });
  onScopeDispose(offUnlocked);

  async function fetchAll(query?: {
    search?: string;
    internal?: boolean;
    isSuspicious?: boolean;
    isBlocked?: boolean;
  }): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const params: Record<string, string | number | undefined> = { limit: 100 };
      if (query?.search) params['search'] = query.search;
      if (query?.internal) params['internal'] = 'true';
      if (query?.isSuspicious) params['is_suspicious'] = 'true';
      if (query?.isBlocked) params['is_blocked'] = 'true';
      const res = await api.get<ContactsListResponse>('/api/contacts', { query: params });
      contacts.value = res.data;
      total.value = res.total;
      // Decrypt ciphertext labels into the shared cache so displayLabel()
      // renders synchronously downstream. No-op when encryption is off.
      await useLabelCrypto().primeLabels(res.data.map((c) => c.label));
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load contacts';
    } finally {
      loading.value = false;
    }
  }

  /** Fetch EVERY contact across all pages (server caps limit at 100). Used by the
   *  label-encryption enable/disable flow, which must cover all labels, not just
   *  the displayed page. Does not touch the shared `contacts` display list. */
  async function fetchAllPages(): Promise<Contact[]> {
    const all: Contact[] = [];
    const PAGE = 100;
    for (let offset = 0; ; offset += PAGE) {
      const res = await api.get<ContactsListResponse>('/api/contacts', { query: { limit: PAGE, offset } });
      all.push(...res.data);
      if (all.length >= res.total || res.data.length === 0) break;
    }
    return all;
  }

  async function create(payload: {
    address: string;
    label: string;
    internal?: boolean;
    isSuspicious?: boolean;
    categoryId?: string | null;
  }): Promise<Contact> {
    // Encrypt the label before it leaves the client (no-op when off).
    const body = { ...payload, label: await useLabelCrypto().encryptForWrite(payload.label) };
    const c = await api.post<Contact>('/api/contacts', body);
    await useLabelCrypto().primeLabels([c.label]);
    contacts.value.unshift(c);
    return c;
  }

  async function update(id: string, payload: Partial<Contact>): Promise<Contact> {
    // Encrypt a label rename before it leaves the client (no-op when off).
    const body = payload.label !== undefined
      ? { ...payload, label: await useLabelCrypto().encryptForWrite(payload.label) }
      : payload;
    const c = await api.put<Contact>(`/api/contacts/${id}`, body);
    await useLabelCrypto().primeLabels([c.label]);
    const idx = contacts.value.findIndex((x) => x.id === id);
    if (idx >= 0) contacts.value[idx] = c;
    return c;
  }

  async function remove(id: string): Promise<void> {
    await api.delete(`/api/contacts/${id}`);
    contacts.value = contacts.value.filter((c) => c.id !== id);
  }

  /** Add an extra address to a contact. Optimistically appends to the
   *  cached row's `additionalAddresses`; rolls back on error. */
  async function addAddress(contactId: string, address: string): Promise<void> {
    const idx = contacts.value.findIndex((x) => x.id === contactId);
    const before = idx >= 0 ? contacts.value[idx]!.additionalAddresses : null;
    if (idx >= 0 && before && !before.includes(address)) {
      contacts.value[idx] = { ...contacts.value[idx]!, additionalAddresses: [...before, address] };
    }
    try {
      await api.post(`/api/contacts/${contactId}/addresses`, { address });
    } catch (err) {
      if (idx >= 0 && before) {
        contacts.value[idx] = { ...contacts.value[idx]!, additionalAddresses: before };
      }
      throw err;
    }
  }

  async function removeAddress(contactId: string, address: string): Promise<void> {
    const idx = contacts.value.findIndex((x) => x.id === contactId);
    const before = idx >= 0 ? contacts.value[idx]!.additionalAddresses : null;
    if (idx >= 0 && before) {
      contacts.value[idx] = {
        ...contacts.value[idx]!,
        additionalAddresses: before.filter((a) => a !== address),
      };
    }
    try {
      await api.delete(`/api/contacts/${contactId}/addresses/${encodeURIComponent(address)}`);
    } catch (err) {
      if (idx >= 0 && before) {
        contacts.value[idx] = { ...contacts.value[idx]!, additionalAddresses: before };
      }
      throw err;
    }
  }

  return {
    contacts, total, loading, error,
    fetchAll, fetchAllPages, create, update, remove,
    addAddress, removeAddress,
  };
}
