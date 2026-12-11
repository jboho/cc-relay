// The channel's seen-message cache, kept in a file under the relay home so a
// restarted channel still refuses a replay. The hub (or anyone on the LAN
// path) can force a channel to reconnect or the process to restart; with the
// cache in memory only, an attacker could then replay one of a peer's real
// messages from the last ~10 minutes and have it delivered as new.
//
// Missing file starts empty (a fresh machine); a damaged file fails closed:
// the channel refuses to start, because starting with an empty cache would
// silently reopen the replay window for everything it forgot.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type SeenEntry, type SeenStore } from "../protocol/replay.js";
import { ConfigError, checkPrivate, readJson, writeJsonAtomic } from "./config.js";
import { z } from "zod";

// The writer never saves more than the guard's 10,000-entry cap, or the same
// key twice; either one in the file means it was edited or damaged.
const MAX_ENTRIES = 10_000;
const SeenFileSchema = z
  .object({
    v: z.literal(1),
    entries: z
      .array(z.tuple([z.string().min(1), z.number().positive()]))
      .max(MAX_ENTRIES)
      .refine((entries) => new Set(entries.map(([key]) => key)).size === entries.length, "duplicate key"),
  })
  .strict();

// Deleting the file at once would reopen the replay window for everything it
// remembered, so the remedy waits out the window first.
const REMEDY =
  " To reset it, stop every relay session for this identity, wait 10 minutes, then delete the file.";

// A holder keeps the lock for one read and one write of a file of at most
// 10,000 entries, so a wait of 2 s means something is wrong, and a lock older
// than 10 s was left by a process that died while holding it.
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const pause = new Int32Array(new SharedArrayBuffer(4));

export function seenCacheStore(path: string, opts: { lockWaitMs?: number } = {}): SeenStore {
  const what = "seen-message cache file";
  const lockPath = `${path}.lock`;
  return {
    locked<T>(fn: () => T): T {
      acquireLock(lockPath, opts.lockWaitMs ?? LOCK_WAIT_MS);
      try {
        return fn();
      } finally {
        rmSync(lockPath, { force: true });
      }
    },
    load(): readonly SeenEntry[] {
      let raw: unknown;
      try {
        raw = readJson(path, what);
      } catch (err) {
        // readJson already throws "permissions" for a loose/symlinked file or
        // home, with its own remedy, and "missing" never reaches here (it
        // reads as undefined). Only damaged content gets the delete-the-file
        // remedy.
        if (err instanceof ConfigError && err.code === "invalid") {
          throw new ConfigError(`${what} ${path} is damaged and can't be read as a cache; the channel fails closed rather than start empty.${REMEDY}`, "invalid", { cause: err });
        }
        throw err;
      }
      if (raw === undefined) return [];
      const parsed = SeenFileSchema.safeParse(raw);
      if (!parsed.success) {
        const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        throw new ConfigError(`${what} ${path} is damaged: ${detail}. The channel fails closed rather than start empty.${REMEDY}`, "invalid", { cause: parsed.error });
      }
      return parsed.data.entries;
    },
    save(entries: readonly SeenEntry[]): void {
      // writeJsonAtomic writes the same 0600 file under the same private home
      // as the other config files (temp file + rename + dir fsync), so a
      // crash can't leave a half-written cache that a restart would call
      // "damaged" and refuse to run.
      writeJsonAtomic(path, { v: 1, entries });
    },
  };
}

// The lock is a file created with O_EXCL ("wx"), which only one process can
// do at a time, holding the creator's pid. admit() is synchronous, so the
// wait blocks the thread for at most lockWaitMs rather than yielding.
function acquireLock(lockPath: string, waitMs: number): void {
  checkPrivate(dirname(lockPath), "cc-relay home", "directory");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(lockPath, String(process.pid), { mode: 0o600, flag: "wx" });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (clearStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(
        `another relay session for this identity has held ${lockPath} for over ${waitMs} ms; the message was dropped rather than delivered unrecorded. If no other session is running, delete that file.`,
      );
    }
    Atomics.wait(pause, 0, 0, 10);
  }
}

// Stale means the pid in the file is no longer running, or the file is older
// than LOCK_STALE_MS (this also covers a lock whose pid was never written).
// The lock is renamed away before it is deleted, and kept only if it is
// still the same file, so a fresh lock taken in between is not removed.
function clearStaleLock(lockPath: string): boolean {
  let ino: number;
  let pid: number;
  let age: number;
  try {
    const st = lstatSync(lockPath);
    ino = st.ino;
    age = Date.now() - st.mtimeMs;
    pid = Number(readFileSync(lockPath, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
  const gone = Number.isInteger(pid) && pid > 0 && !processRunning(pid);
  if (!gone && age < LOCK_STALE_MS) return false;
  const grave = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockPath, grave);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
  if (lstatSync(grave).ino !== ino) {
    // Another process replaced the stale lock first; put its lock back.
    renameSync(grave, lockPath);
    return false;
  }
  rmSync(grave, { force: true });
  return true;
}

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
