/**
 * Insertion-bounded Map: a thin wrapper over a JS Map that evicts the oldest
 * entry once `maxSize` is exceeded. Used for module-level caches that already
 * prune by TTL but, between prunes, could grow without bound under a flood of
 * distinct keys (one attacker can mint unlimited wallet-challenge nonces or
 * unknown counterparty addresses faster than the TTL sweep reclaims them →
 * unbounded heap growth = a slow OOM DoS).
 *
 * JS Maps preserve insertion order, so the first key is always the oldest;
 * evicting it is O(1). This is a coarse FIFO, not a true LRU — adequate here
 * because the TTL sweep does the real expiry and this is only the safety
 * ceiling that caps worst-case residency.
 */
export class BoundedMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    return this.map.get(key);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): void {
    // Re-inserting an existing key shouldn't trip the cap; delete first so the
    // size check below reflects the true post-set count.
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }

  keys(): IterableIterator<K> {
    return this.map.keys();
  }
}
