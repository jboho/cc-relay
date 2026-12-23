// The channel's seen-message cache, kept in a file under the relay home so a
// restarted channel still refuses a replay. The hub (or anyone on the LAN
// path) can force a channel to reconnect or the process to restart; with the
// cache in memory only, an attacker could then replay one of a peer's real
// messages from the last ~10 minutes and have it delivered as new.
//
// Missing file starts empty (a fresh machine); a damaged file fails closed:
// the channel refuses to start, because starting with an empty cache would
// silently reopen the replay window for everything it forgot.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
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
// 10,000 entries, so a wait of 2 s means something is wrong. A lock with no
// pid in it is older than 10 s only if its writer died between creating it
// and writing the pid.
const LOCK_WAIT_MS = 2_000;
const LOCK_NO_PID_STALE_MS = 10_000;
const PS_TIMEOUT_MS = 1_000;
const pause = new Int32Array(new SharedArrayBuffer(4));

// Every error the store throws means the same thing: a message was dropped
// over the seen cache (the lock couldn't be taken, or the cache couldn't be
// read or written). Each is marked here so the channel can tell the session,
// throttled, instead of only the stderr log, which ends up in Claude Code's
// MCP log where the user doesn't look, while the sender is told only that the
// hub handed the message on.
const cacheProblems = new WeakSet<object>();

// The marked error's message, for the channel's session-facing notice; it
// already names the file and what to do about it.
export function seenCacheProblem(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && cacheProblems.has(err) && err instanceof Error ? err.message : undefined;
}

function asCacheProblem<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error) cacheProblems.add(err);
    throw err;
  }
}

export function seenCacheStore(path: string, opts: { lockWaitMs?: number } = {}): Required<SeenStore> {
  const what = "seen-message cache file";
  const lock = { path: `${path}.lock`, breaker: `${path}.lock.break` };
  return {
    locked<T>(fn: () => T): T {
      return asCacheProblem(() => {
        const token = acquireLock(lock, opts.lockWaitMs ?? LOCK_WAIT_MS);
        let result: T;
        try {
          result = fn();
          // A live session's lock goes only by hand deletion, or when a
          // contender misreads it as a reused pid (see isStale on clock
          // changes). If it went, another session may have admitted alongside
          // this one: drop the message.
          if (readLock(lock.path)?.text !== token) {
            throw new Error(`${lock.path} was removed while this session held it; the message was dropped rather than delivered unrecorded.`);
          }
        } catch (err) {
          try {
            releaseLock(lock.path, token);
          } catch (releaseErr) {
            throw withReleaseFailure(err, releaseErr);
          }
          throw err;
        }
        releaseLock(lock.path, token);
        return result;
      });
    },
    load(): readonly SeenEntry[] {
      return asCacheProblem(() => loadFrom(path, what));
    },
    save(entries: readonly SeenEntry[]): void {
      // writeJsonAtomic writes the same 0600 file under the same private home
      // as the other config files (temp file + rename + dir fsync), so a
      // crash can't leave a half-written cache that a restart would call
      // "damaged" and refuse to run.
      asCacheProblem(() => writeJsonAtomic(path, { v: 1, entries }));
    },
  };
}

// The first error usually names the remedy (a damaged cache, say), so its text
// leads; the log and the session's notice print only the message, so the
// release failure goes in there too. When the lock path itself is the problem,
// both steps fail with the same words, and once is enough.
function withReleaseFailure(err: unknown, releaseErr: unknown): unknown {
  const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
  if (text(err) === text(releaseErr)) return err;
  // Node's own fs errors have no final period.
  const first = text(err).replace(/\.?$/, ".");
  return new AggregateError([err, releaseErr], `${first} Releasing the lock then failed too: ${text(releaseErr)}`);
}

function loadFrom(path: string, what: string): readonly SeenEntry[] {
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
}

// The lock is a file created with O_EXCL ("wx"), which only one process can
// do at a time, holding "<pid>:<random>" so a holder can tell its own lock
// from a later one. admit() is synchronous, so the wait blocks the thread for
// at most waitMs rather than yielding.
function acquireLock(lock: { path: string; breaker: string }, waitMs: number): string {
  checkPrivate(dirname(lock.path), "cc-relay home", "directory");
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const deadline = performance.now() + waitMs;
  // A pid's start time can't change while acquireLock runs, and ps costs a
  // fork, so each holder pid is read at most once per wait.
  const startTimes = new Map<number, number | undefined>();
  for (;;) {
    if (createExclusive(lock.path, token)) return token;
    const holder = clearStaleLock(lock, startTimes);
    if (createExclusive(lock.path, token)) return token;
    if (performance.now() >= deadline) {
      throw new Error(
        `another relay session for this identity${holder ? ` (pid ${holder})` : ""} has held ${lock.path} for over ${waitMs} ms; the message was dropped rather than delivered unrecorded. If no relay session is running, delete that file.`,
      );
    }
    Atomics.wait(pause, 0, 0, 1);
  }
}

function createExclusive(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

// Removes the lock only if it still holds this session's token. While a
// session's pid is running a contender removes its lock only on the misread
// isStale describes, so a swap between this read and the unlink needs that and
// a new lock taken within microseconds.
function releaseLock(path: string, token: string): void {
  if (readLock(path)?.text === token) rmSync(path, { force: true });
}

// A lock is stale when the pid in it is not running, is this process's own
// (admit is synchronous, so this process never holds the lock while asking
// for it: an own-pid lock is one a failed release left behind), or started
// after the lock was written: a process that started later cannot be the one
// that wrote it, so the writer died holding the lock and the OS reused its
// pid (macOS reuses pids readily). A running pid that started before the
// write is never cleared, however old the lock — not even on a plain time
// limit, which would let two sessions admit the same message. Returns the pid
// still holding it.
//
// Clearing happens only while holding the breaker file, and only if the lock
// still has the text that was judged stale, so two sessions clearing at once
// can't remove a fresh lock taken in between.
function clearStaleLock(lock: { path: string; breaker: string }, startTimes: Map<number, number | undefined>): number | undefined {
  const seen = readLock(lock.path);
  if (!seen) return undefined;
  const pid = lockPid(seen.text);
  if (!isStale(pid, seen.mtimeMs, startTimes)) return pid;
  if (!createExclusive(lock.breaker, String(process.pid))) {
    // A breaker left by a crash mid-clear is cleared by the same rule. Two
    // sessions doing that at once could both hold it; that needs a crash
    // inside the few microseconds a breaker is held.
    const breaker = readLock(lock.breaker);
    if (breaker && isStale(lockPid(breaker.text), breaker.mtimeMs, startTimes)) rmSync(lock.breaker, { force: true });
    return pid;
  }
  try {
    if (readLock(lock.path)?.text === seen.text) rmSync(lock.path, { force: true });
  } finally {
    rmSync(lock.breaker, { force: true });
  }
  return undefined;
}

function lockPid(text: string): number | undefined {
  const pid = Number(text.split(":")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isStale(pid: number | undefined, writtenAt: number, startTimes: Map<number, number | undefined>): boolean {
  if (pid === undefined) return Date.now() - writtenAt >= LOCK_NO_PID_STALE_MS;
  if (pid === process.pid || !processRunning(pid)) return true;
  // The pid runs, but when it started says whether it can be the writer. When
  // the start time can't be read at all, the holder stays live: clearing a
  // live holder's lock would let two sessions admit the same message.
  if (!startTimes.has(pid)) startTimes.set(pid, processStart(pid));
  const start = startTimes.get(pid);
  // ps resolves the start only to the whole second and rounds it down, so a
  // start at or before the write time is inconclusive — too close to tell —
  // and the holder stays live. A start strictly after the write can only be a
  // reused pid, so the lock clears like a dead pid's. Both times are wall
  // clock, so a clock change can make a live holder's start read as after its
  // write: on macOS a set-back between the start and the write, on Linux
  // (which derives the start from the current clock) a step forward after the
  // write, larger than the gap between start and write. The lock is then
  // cleared and the holder's token check drops its message.
  return start !== undefined && start > writtenAt;
}

// Reads a lock file without following a symlink or blocking on a FIFO (the
// same guards as config.ts's openPrivate). Anything but a regular file at the
// lock path is an error naming it, rather than a hang or a bare EISDIR.
function readLock(path: string): { text: string; mtimeMs: number } | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw notALockFile(path);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw notALockFile(path);
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString("utf8", 0, n), mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function notALockFile(path: string): Error {
  return new Error(`${path} is not a regular file; every message is dropped until it is deleted.`);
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

// The pid's start time as a ms clock value, or undefined when it can't be
// read: no ps, a ps that doesn't know lstart (macOS and Linux procps both do),
// a ps that hangs past PS_TIMEOUT_MS, or a start time that doesn't parse. ps
// prints the start in the local time zone, which Date.parse also assumes; in
// the hour a clock change repeats, Date.parse takes the earlier reading, which
// keeps the holder. LC_ALL=C keeps day and month names in English: under a
// German locale ps prints "Sa. 19 Dez.", which Date.parse can't read.
function processStart(pid: number): number | undefined {
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (out.error || out.status !== 0) return undefined;
  const start = Date.parse(out.stdout.trim());
  return Number.isNaN(start) ? undefined : start;
}
