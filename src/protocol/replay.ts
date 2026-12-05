// "full" is distinct from "seen" so a caller can tell an attack on the cache
// (or a sizing bug) apart from an actual replay; both still fail closed.
export type Admission = "new" | "seen" | "full";

export const SEEN_MAX_ENTRIES = 10_000;

// Persistence hooks so the seen-message cache can live in a file under the
// relay home: `initial` seeds the guard at construction (entries restored from
// the file), and `persist` is called after every state change so the file can
// be rewritten. Entries are key → absolute expiry (ms).
export interface ReplayGuardHooks {
  initial?: readonly (readonly [string, number])[];
  persist?: (entries: ReadonlyMap<string, number>) => void;
}

export class ReplayGuard {
  // Insertion order equals expiry order because every entry gets the same TTL,
  // which lets prune() stop at the first live entry.
  private readonly expiries = new Map<string, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = SEEN_MAX_ENTRIES,
    private readonly hooks: ReplayGuardHooks = {},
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
    // Restored entries keep the file's own ordering (expiry order) so the
    // insertion-order-equals-expiry-order invariant below still holds; the
    // loader sorts before passing them in.
    for (const [key, expiry] of hooks.initial ?? []) {
      if (!Number.isFinite(expiry)) throw new RangeError("ReplayGuard: initial entry has a non-finite expiry");
      this.expiries.set(key, expiry);
    }
  }

  // "new" the first time a key is seen within the TTL, "seen" for a repeat.
  // When full it returns "full" (fail closed) instead of evicting live
  // entries, since eviction would reopen a replay window.
  admit(key: string, now: number): Admission {
    this.prune(now);
    if (this.expiries.has(key)) return "seen";
    if (this.expiries.size >= this.maxEntries) return "full";
    this.expiries.set(key, now + this.ttlMs);
    this.hooks.persist?.(this.expiries);
    return "new";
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
}
