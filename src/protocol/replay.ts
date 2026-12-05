import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// "full" is distinct from "seen" so a caller can tell an attack on the cache
// (or a sizing bug) apart from an actual replay; both still fail closed.
export type Admission = "new" | "seen" | "full";

export class ReplayGuard {
  // Insertion order equals expiry order because every entry gets the same TTL,
  // which lets prune() stop at the first live entry.
  // protected so PersistedReplayGuard can save/load the map.
  protected readonly expiries = new Map<string, number>();

  constructor(
    protected readonly ttlMs: number,
    protected readonly maxEntries = 10_000,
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
  }

  // "new" the first time a key is seen within the TTL, "seen" for a repeat.
  // When full it returns "full" (fail closed) instead of evicting live
  // entries, since eviction would reopen a replay window.
  admit(key: string, now: number): Admission {
    this.prune(now);
    if (this.expiries.has(key)) return "seen";
    if (this.expiries.size >= this.maxEntries) return "full";
    this.expiries.set(key, now + this.ttlMs);
    return "new";
  }

  checkAndRemember(key: string, now: number): boolean {
    return this.admit(key, now) === "new";
  }

  get size(): number {
    return this.expiries.size;
  }

  protected prune(now: number): void {
    for (const [key, expiry] of this.expiries) {
      if (expiry > now) break;
      this.expiries.delete(key);
    }
  }
}

interface PersistedEntry {
  key: string;
  expiry: number;
}

// Writes an array of {key, expiry} to a mode-600 file atomically (temp file +
// rename) so a crash mid-write doesn't corrupt the cache.
function writeSeenFileAtomic(path: string, entries: PersistedEntry[]): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, Buffer.from(JSON.stringify(entries)), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
    return; // Best-effort: a write failure must not break message delivery.
  }
  // Best-effort durability against a process/OS crash.
  try {
    const dirFd = openSync(dirname(path), fsConstants.O_RDONLY);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Ignore: not worth failing over.
  }
}

// A ReplayGuard that keeps its seen-message cache in a file under the relay
// home, so a restarted channel still refuses a message it already saw within
// the window. A missing file starts empty; a damaged one (unparseable JSON,
// wrong shape) also starts empty so old messages can't leak through.
export class PersistedReplayGuard extends ReplayGuard {
  constructor(
    private readonly filePath: string,
    ttlMs: number,
    maxEntries = 10_000,
  ) {
    super(ttlMs, maxEntries);
    this.load();
  }

  override admit(key: string, now: number): Admission {
    const result = super.admit(key, now);
    if (result === "new") {
      this.save();
    }
    return result;
  }

  // Load entries from the persisted file. Missing or corrupt → start empty.
  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf8");
    } catch {
      return; // Missing file or read error → start empty (fail closed).
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // Corrupt JSON → start empty (fail closed).
    }
    if (!Array.isArray(parsed)) return;
    // Load every valid entry regardless of expiry; admit()'s prune(now) cleans
    // up expired entries on the first call, using the caller's own time base.
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const { key, expiry } = entry as Record<string, unknown>;
      if (typeof key !== "string" || typeof expiry !== "number") continue;
      if (!Number.isFinite(expiry)) continue;
      this.expiries.set(key, expiry);
    }
  }

  // Save the current entries to the file atomically.
  private save(): void {
    const entries: PersistedEntry[] = [];
    for (const [key, expiry] of this.expiries) {
      entries.push({ key, expiry });
    }
    writeSeenFileAtomic(this.filePath, entries);
  }
}