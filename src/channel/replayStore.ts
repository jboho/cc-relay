import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { SEEN_TTL_MS } from "../protocol/receive.js";
import { ReplayGuard, type Admission } from "../protocol/replay.js";
import { ConfigError, writeJsonAtomic } from "./config.js";

// The seen-message cache must survive a channel restart, or an attacker who can
// force a reconnect (a hub operator, or anyone on the LAN path) can replay one
// of a peer's real messages from the last few minutes and have it shown as new.
// So the cache lives in a 0600 file under the relay home instead of in memory.
//
// A missing file starts empty (a fresh machine has seen nothing). A damaged
// file fails closed: we refuse to start rather than discard the cache and reset
// the window, since an empty cache would let every previously-seen message back
// through.

// The on-disk shape: a plain object mapping each remembered replay key to its
// absolute expiry in epoch milliseconds.
interface SeenFile {
  [key: string]: number;
}

export interface PersistentReplayOptions {
  // Where the cache lives; the parent (the relay home) is written 0700 and
  // writeJsonAtomic checks it stays private before every write.
  path: string;
  // Same window the in-memory guard defaults to; overridable only for tests.
  ttlMs?: number;
  maxEntries?: number;
  // Overridable so tests drive the clock without waiting; defaults to Date.now.
  now?: () => number;
}

export class PersistentReplayGuard {
  private readonly guard: ReplayGuard;
  private readonly path: string;

  private constructor(guard: ReplayGuard, path: string) {
    this.guard = guard;
    this.path = path;
  }

  // Reads and seeds the cache from disk. Throws (fail closed) on a file that
  // exists but can't be trusted: a symlink, a non-regular file, unreadable
  // bytes, or content that isn't the expected shape.
  static open(opts: PersistentReplayOptions): PersistentReplayGuard {
    const now = opts.now ?? Date.now;
    const guard = new ReplayGuard(opts.ttlMs ?? SEEN_TTL_MS, opts.maxEntries);
    guard.restore(loadSeenCache(opts.path, now()));
    return new this(guard, opts.path);
  }

  // The one method the channel server calls, on every inbound message. On a
  // first sight we persist the now-live cache so a restart still remembers it;
  // a repeat or a full cache changes nothing on disk, so nothing is written.
  admit(key: string, now: number): Admission {
    const decision = this.guard.admit(key, now);
    if (decision === "new") this.persist();
    return decision;
  }

  checkAndRemember(key: string, now: number): boolean {
    return this.admit(key, now) === "new";
  }

  get size(): number {
    return this.guard.size;
  }

  private persist(): void {
    // Write the live cache as-is: admit() just pruned, so every entry is one
    // still inside its window and the file never grows past the live window.
    const entries = this.guard.snapshot();
    const seen: SeenFile = {};
    for (const [key, expiry] of entries) seen[key] = expiry;
    // writeJsonAtomic writes 0600 and renames over the old file, so a reader
    // never sees a half-written cache.
    writeJsonAtomic(this.path, seen);
  }
}

// A missing file is an empty cache, not an error. Anything else that is present
// but not a trustworthy, well-formed cache throws ConfigError: a restarted
// channel then refuses to run rather than start with a blank slate.
function loadSeenCache(path: string, now: number): Map<string, number> {
  let fd: number;
  try {
    // O_NOFOLLOW closes the "swap the file for a symlink" race (a separate
    // open would follow it); O_NONBLOCK keeps a FIFO standing in for the file
    // from hanging the read forever.
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return new Map();
    // A symlink (ELOOP) or any other read failure means we can't trust the
    // cache; fail closed rather than fall back to empty.
    throw new ConfigError(`seen-message cache ${path} is unreadable; it will not be used until removed`, "invalid", { cause: err });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ConfigError(`seen-message cache ${path} is not a regular file`, "invalid");
    const raw = readFileSync(fd, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parseSeenCache(parsed, now, path);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`seen-message cache ${path} is corrupt; it will not be used until removed`, "invalid", { cause: err });
  } finally {
    closeSync(fd);
  }
}

// A cache the disk gave us is only trusted if it is a plain object whose every
// value is a finite number. We keep only entries still inside their window:
// expired ones are gone from memory, so keeping them would just grow the file.
function parseSeenCache(parsed: unknown, now: number, path: string): Map<string, number> {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`seen-message cache ${path} is corrupt: expected an object`, "invalid");
  }
  const live = new Map<string, number>();
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ConfigError(`seen-message cache ${path} is corrupt: a bad entry`, "invalid");
    }
    if (value > now) live.set(key, value);
  }
  return live;
}
