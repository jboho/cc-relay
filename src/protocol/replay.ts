// "full" is distinct from "seen" so a caller can tell an attack on the cache
// (or a sizing bug) apart from an actual replay; both still fail closed.
export type Admission = "new" | "seen" | "full";

// A remembered key and its expiry (ms clock value). Keys carry no secrets:
// the channel uses "<sender id>:<message id>".
export type SeenEntry = [string, number];

// Where a ReplayGuard's cache survives a restart. The hub (or anyone on the
// network path) can force a channel to reconnect or the process to restart;
// without persistence the cache is empty again and a replay of a real message
// from the last few minutes shows up as new.
export interface SeenStore {
  // Called once, in the constructor. A missing cache is no entries. A cache
  // that exists but can't be read or doesn't make sense must THROW: starting
  // empty would reopen the replay window for everything it forgot.
  load(): readonly SeenEntry[];
  // Called after a new key is admitted, with the live entries. A failure must
  // propagate out of admit(): a message whose receipt we can't persist is
  // dropped (fail closed) rather than delivered unremembered.
  save(entries: readonly SeenEntry[]): void;
  // Runs one admit's load, check and save while no other writer of the same
  // store can, so two sessions sharing it never lose each other's entries. A
  // failure to get exclusive access must throw, like save.
  locked?<T>(fn: () => T): T;
}

export class ReplayGuard {
  // Insertion order equals expiry order because every entry gets the same TTL,
  // which lets prune() stop at the first live entry. restore() re-inserts in
  // expiry order, so the invariant also holds after a load.
  private readonly expiries = new Map<string, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 10_000,
    private readonly store?: SeenStore,
  ) {
    // A NaN/zero/negative TTL silently reopens the replay window: prune()'s
    // `expiry > now` check and admit's `now + ttlMs` both go wrong in ways
    // that let every entry through immediately, rather than failing loudly.
    // Both are our own config, never caller-supplied peer data, so this
    // must throw rather than fail open.
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("ReplayGuard: ttlMs must be a finite number > 0");
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError("ReplayGuard: maxEntries must be a positive integer");
    }
    if (store) {
      this.restore(store.load());
      // A cache bigger than maxEntries can't be truncated: the dropped keys
      // are exactly the replays we'd stop refusing, so that fails closed too.
      if (this.expiries.size > this.maxEntries) {
        throw new RangeError("ReplayGuard: the store holds more keys than maxEntries; refusing to start");
      }
    }
  }

  // "new" the first time a key is seen within the TTL, "seen" for a repeat.
  // When full it returns "full" (fail closed) instead of evicting live
  // entries, since eviction would reopen a replay window.
  admit(key: string, now: number): Admission {
    const store = this.store;
    if (!store) return this.admitHere(key, now);
    // Another session on the same identity can write the same store (a hub
    // that ignores the one-connection rule can deliver to both), so every
    // admit re-reads it: a message either session saw is refused by both.
    const step = (): Admission => {
      this.restore(store.load());
      return this.admitHere(key, now);
    };
    return store.locked ? store.locked(step) : step();
  }

  private admitHere(key: string, now: number): Admission {
    this.prune(now);
    if (this.expiries.has(key)) return "seen";
    if (this.expiries.size >= this.maxEntries) this.sweep(now);
    if (this.expiries.size >= this.maxEntries) return "full";
    this.expiries.set(key, now + this.ttlMs);
    // Save after the insert, not before: if the write fails, the throw here
    // propagates out of admit() and the message is dropped, so a restart can
    // never find an entry the in-memory cache refused.
    this.store?.save([...this.expiries.entries()]);
    return "new";
  }

  // Whether a key is currently remembered, WITHOUT recording it. Lets a
  // caller refuse a known key before doing expensive follow-up work while
  // admit() stays the only path that records, so the cache still fills only
  // with keys a caller deliberately remembered.
  has(key: string, now: number): boolean {
    const step = (): boolean => {
      this.prune(now);
      return this.expiries.has(key);
    };
    const store = this.store;
    if (!store) return step();
    // Same store discipline as admit(): another session may have remembered
    // this key since our last look, so re-read before answering.
    if (store.locked) return store.locked(step);
    this.restore(store.load());
    return step();
  }

  checkAndRemember(key: string, now: number): boolean {
    return this.admit(key, now) === "new";
  }

  get size(): number {
    return this.expiries.size;
  }

  private prune(now: number): void {
    for (const [key, expiry] of this.expiries) {
      if (expiry > now) break;
      this.expiries.delete(key);
    }
  }

  // prune() stops at the first live entry, so a restored entry that expires
  // later than newer ones (written while the clock was ahead) would hold
  // expired entries behind it. Before refusing as full, drop every expired one.
  private sweep(now: number): void {
    for (const [key, expiry] of this.expiries) if (expiry <= now) this.expiries.delete(key);
  }

  // Merges stored entries into the cache, keeping the later expiry for a key
  // in both, and re-inserts everything in expiry order so prune() stays exact.
  private restore(entries: readonly SeenEntry[]): void {
    if (!Array.isArray(entries) || entries.some((e) => !Array.isArray(e) || e.length !== 2)) {
      throw new RangeError("ReplayGuard: the store's load() must return [key, expiry] pairs");
    }
    const merged = new Map(this.expiries);
    for (const [key, expiry] of entries) {
      if (typeof key !== "string" || key === "" || !Number.isFinite(expiry) || expiry <= 0) {
        throw new RangeError("ReplayGuard: the store's load() returned a malformed [key, expiry] pair");
      }
      if (expiry > (merged.get(key) ?? 0)) merged.set(key, expiry);
    }
    this.expiries.clear();
    for (const [key, expiry] of [...merged].sort((a, b) => a[1] - b[1])) this.expiries.set(key, expiry);
  }
}
