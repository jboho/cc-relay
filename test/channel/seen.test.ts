import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ReplayGuard } from "../../src/protocol/replay.js";
import { seenCacheProblem, seenCacheStore } from "../../src/channel/seen.js";
import { tempHomes } from "./helpers.js";

const nextHome = tempHomes("seen");
const TTL = 600_000;
const T0 = 1_000_000_000_000;

// The seen file lives in a 0700 home (the private-home checks inside
// readJson/writeJsonAtomic refuse anything looser), so every test needs one.
function homeWithSeen(): string {
  const home = nextHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return join(home, "seen.json");
}

function cacheOf(path: string): { v: number; entries: [string, number][] } {
  return JSON.parse(readFileSync(path, "utf8")) as { v: number; entries: [string, number][] };
}

const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

// A pid that stays running for the test: another session holding the lock.
function runningProcess(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("could not start a child process");
  return child.pid;
}

// The pid's start time, read the same way the store reads it (ps prints local
// time and Date.parse assumes it), so a test can pick a lock age the holder
// provably predates. undefined when ps can't be asked.
function pidStart(pid: number): number | undefined {
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  if (out.error || out.status !== 0) return undefined;
  const start = Date.parse(out.stdout.trim());
  return Number.isNaN(start) ? undefined : start;
}

// Runs fn with these environment variables set, restoring them after. A
// directory put first on PATH holds a fake ps; an empty one alone means there
// is no ps at all.
function withEnv(vars: Record<string, string>, fn: () => void): void {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function emptyDir(): string {
  const dir = nextHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

describe("seenCacheStore", () => {
  test("a missing file starts empty", () => {
    expect(seenCacheStore(homeWithSeen()).load()).toEqual([]);
  });

  test("a restarted guard still refuses a message seen before the restart", () => {
    const path = homeWithSeen();
    const store = seenCacheStore(path);
    const before = new ReplayGuard(TTL, 100, store);
    expect(before.admit("bob:m1", T0)).toBe("new");
    // A fresh guard on the same file is the restart.
    const after = new ReplayGuard(TTL, 100, store);
    expect(after.admit("bob:m1", T0 + 60_000)).toBe("seen");
    // ...while a genuinely new message still goes through.
    expect(after.admit("bob:m2", T0 + 60_000)).toBe("new");
  });

  test("entries older than the TTL are forgotten on restart", () => {
    const path = homeWithSeen();
    const store = seenCacheStore(path);
    const before = new ReplayGuard(TTL, 100, store);
    expect(before.admit("bob:m1", T0)).toBe("new");
    const after = new ReplayGuard(TTL, 100, store);
    expect(after.admit("bob:m1", T0 + TTL)).toBe("new");
  });

  test("the cache file is written 0600, inside the private home", () => {
    const path = homeWithSeen();
    const before = new ReplayGuard(TTL, 100, seenCacheStore(path));
    expect(before.admit("bob:m1", T0)).toBe("new");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a file that is not JSON fails closed, not empty", () => {
    const path = homeWithSeen();
    writeFileSync(path, "this is not a cache", { mode: 0o600 });
    expect(() => new ReplayGuard(TTL, 100, seenCacheStore(path))).toThrow(/damaged/);
  });

  test.each([
    { v: 2, entries: [] },
    { entries: [] },
    { v: 1, entries: [], extra: true },
    { v: 1, entries: [["a", "not a number"]] },
    { v: 1, entries: [["a", 1], "b"] },
    { v: 1, entries: [[123, 5]] },
    { v: 1, entries: [["", 5]] },
    { v: 1, entries: [["a", -1]] },
    { v: 1, entries: [["a", 5], ["a", 6]] },
  ])("a wrong-shaped file %j fails closed, not empty", (file) => {
    const path = homeWithSeen();
    writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
    expect(() => new ReplayGuard(TTL, 100, seenCacheStore(path))).toThrow(/damaged/);
  });

  test("a world-readable cache file fails closed", () => {
    const path = homeWithSeen();
    writeFileSync(path, JSON.stringify({ v: 1, entries: [["a", T0 + TTL]] }), { mode: 0o644 });
    expect(() => new ReplayGuard(TTL, 100, seenCacheStore(path))).toThrow(/other users/);
  });

  test("a file holding more keys than maxEntries fails closed instead of truncating", () => {
    const path = homeWithSeen();
    const entries = Array.from({ length: 3 }, (_, i) => [`k${i}`, T0 + TTL]);
    writeFileSync(path, JSON.stringify({ v: 1, entries }), { mode: 0o600 });
    // Truncating would forget the dropped keys and let their replays through.
    expect(() => new ReplayGuard(TTL, 2, seenCacheStore(path))).toThrow();
  });

  test("a file over the 10,000-entry cap is damaged, and the error says how to reset it", () => {
    const path = homeWithSeen();
    const entries = Array.from({ length: 10_001 }, (_, i) => [`k${i}`, T0 + TTL]);
    writeFileSync(path, JSON.stringify({ v: 1, entries }), { mode: 0o600 });
    expect(() => new ReplayGuard(TTL, 10_000, seenCacheStore(path))).toThrow(
      expect.objectContaining({ code: "invalid", message: expect.stringMatching(/stop every relay session.*wait 10 minutes, then delete the file/) }),
    );
  });

  test("two sessions on one file refuse each other's messages and keep each other's entries", () => {
    const path = homeWithSeen();
    const one = new ReplayGuard(TTL, 100, seenCacheStore(path));
    const two = new ReplayGuard(TTL, 100, seenCacheStore(path));
    expect(one.admit("bob:m1", T0)).toBe("new");
    expect(two.admit("bob:m1", T0 + 1)).toBe("seen");
    expect(two.admit("bob:m2", T0 + 2)).toBe("new");
    expect(one.admit("bob:m2", T0 + 3)).toBe("seen");
    expect(cacheOf(path).entries.map(([key]) => key).sort()).toEqual(["bob:m1", "bob:m2"]);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a lock whose pid started before the lock was written is kept, even when old", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    // pid 1 (launchd/init) has been up since boot, long before this lock was
    // written, so it can only be a live holder. A holder that is only paused
    // must keep its lock, or two sessions could both admit the same message.
    // Without a readable start for pid 1 the lock would be kept anyway and the
    // test would prove nothing, so that fails here instead.
    expect(process.pid).not.toBe(1);
    const boot = pidStart(1);
    expect(boot).toBeDefined();
    writeFileSync(`${path}.lock`, "1:other", { mode: 0o600 });
    // Backdate only as far back as pid 1 has been running, so the lock is old
    // while its holder still provably started before the write.
    const age = Math.min(60_000, (Date.now() - (boot ?? 0)) / 2);
    const old = new Date(Date.now() - age);
    utimesSync(`${path}.lock`, old, old);
    expect(() => guard.admit("bob:m1", T0)).toThrow(new RegExp(`another relay session for this identity \\(pid 1\\) has held`));
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe("1:other");
  });

  test("a reused pid is still detected when the user's locale isn't English", () => {
    // A fake ps that answers as under a German locale ("Sa. 19 Dez.", which
    // Date.parse can't read) unless it runs with LC_ALL=C. A real German
    // locale may not be installed where the tests run.
    const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
    expect(realPs).toMatch(/^\//);
    const bin = emptyDir();
    writeFileSync(join(bin, "ps"), `#!/bin/sh\n[ "$LC_ALL" = C ] && exec ${realPs} "$@"\necho "Sa. 19 Dez. 14:55:22 2026"\n`, { mode: 0o700 });
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const pid = runningProcess();
    writeFileSync(`${path}.lock`, `${pid}:other`, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    // LC_ALL is set too, so a C locale already in the test's environment
    // can't stand in for the store's own.
    withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}`, LC_ALL: "de_DE.UTF-8" }, () => {
      expect(guard.admit("bob:m1", T0)).toBe("new");
    });
  });

  test("a running pid whose start time can't be read keeps its lock", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const pid = runningProcess();
    writeFileSync(`${path}.lock`, `${pid}:other`, { mode: 0o600 });
    // Backdated, so a readable start (after the write) would clear it.
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    withEnv({ PATH: emptyDir() }, () => {
      expect(() => guard.admit("bob:m1", T0)).toThrow(new RegExp(`\\(pid ${pid}\\) has held`));
    });
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(`${pid}:other`);
  });

  test("a pid that started in the same second the lock was written keeps it", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const pid = runningProcess();
    const start = pidStart(pid);
    expect(start).toBeDefined();
    writeFileSync(`${path}.lock`, `${pid}:other`, { mode: 0o600 });
    // ps gives the start rounded down to the second; a lock written at that
    // second may predate the real start, so ps can't tell which came first.
    const sameSecond = new Date(start ?? 0);
    utimesSync(`${path}.lock`, sameSecond, sameSecond);
    expect(() => guard.admit("bob:m1", T0)).toThrow(new RegExp(`\\(pid ${pid}\\) has held`));
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(`${pid}:other`);
  });

  test("a lock whose pid is running but started after the lock was written is cleared", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    // The session that wrote the lock died holding it, and the OS later gave
    // its pid to an unrelated process, which cannot be the writer.
    const pid = runningProcess();
    writeFileSync(`${path}.lock`, `${pid}:other`, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    expect(guard.admit("bob:m1", T0)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a lock left with this process's own pid (a failed release) is cleared", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    writeFileSync(`${path}.lock`, `${process.pid}:leftover`, { mode: 0o600 });
    expect(guard.admit("bob:m1", T0)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a session never removes a lock that is not its own", () => {
    const path = homeWithSeen();
    const store = seenCacheStore(path);
    expect(() =>
      store.locked(() => {
        writeFileSync(`${path}.lock`, "999999:someone-else", { mode: 0o600 });
      }),
    ).toThrow(/was removed while this session held it/);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe("999999:someone-else");
  });

  test("a stale lock is left alone while another running session is clearing it", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, `${dead}:gone`, { mode: 0o600 });
    writeFileSync(`${path}.lock.break`, String(runningProcess()), { mode: 0o600 });
    expect(() => guard.admit("bob:m1", T0)).toThrow(/has held/);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(`${dead}:gone`);
  });

  test("a breaker file whose pid is running but started after it was written is cleared", () => {
    const path = homeWithSeen();
    // The lock is only taken on a second try, after the breaker is cleared, and
    // reading a start time (ps) can take over 50 ms on a busy machine.
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, `${dead}:gone`, { mode: 0o600 });
    const pid = runningProcess();
    writeFileSync(`${path}.lock.break`, String(pid), { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock.break`, old, old);
    expect(guard.admit("bob:m1", T0)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(`${path}.lock.break`)).toBe(false);
  });

  test("a breaker file left by a process that has exited is cleared", () => {
    const path = homeWithSeen();
    // Needs a second try too, so no short lockWaitMs.
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, `${dead}:gone`, { mode: 0o600 });
    writeFileSync(`${path}.lock.break`, String(dead), { mode: 0o600 });
    expect(guard.admit("bob:m1", T0)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(`${path}.lock.break`)).toBe(false);
  });

  test.each([
    ["a dangling symlink", (p: string) => symlinkSync(`${p}.nowhere`, p)],
    ["a directory", (p: string) => mkdirSync(p)],
    ["a FIFO", (p: string) => expect(spawnSync("mkfifo", [p]).status).toBe(0)],
  ])("%s at the lock path is an error naming it, not a hang", (_name, make) => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    make(`${path}.lock`);
    expect(() => guard.admit("bob:m1", T0)).toThrow(/seen\.json\.lock is not a regular file/);
  });

  test("a lock left by a process that has exited is cleared", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, `${dead}:gone`, { mode: 0o600 });
    expect(guard.admit("bob:m1", T0)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a lock file with no pid is cleared once it is older than 10 seconds, not before", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    writeFileSync(`${path}.lock`, "", { mode: 0o600 });
    expect(() => guard.admit("bob:m1", T0)).toThrow(/held/);
    const old = new Date(Date.now() - 11_000);
    utimesSync(`${path}.lock`, old, old);
    expect(guard.admit("bob:m1", T0)).toBe("new");
  });

  test("the lock is released when an admit throws", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path));
    mkdirSync(path);
    expect(() => guard.admit("bob:m1", T0)).toThrow();
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  // Puts a directory where the held lock was, so releasing the lock throws.
  function breakRelease(path: string): void {
    rmSync(`${path}.lock`);
    mkdirSync(`${path}.lock`);
  }

  function thrownBy(fn: () => unknown): unknown {
    try {
      fn();
    } catch (err) {
      return err;
    }
    throw new Error("expected a throw");
  }

  test("a failed lock release doesn't hide the error the locked function threw", () => {
    const path = homeWithSeen();
    const store = seenCacheStore(path);
    writeFileSync(path, "this is not a cache", { mode: 0o600 });
    let first: unknown;
    const err = thrownBy(() =>
      store.locked(() => {
        breakRelease(path);
        first = thrownBy(() => store.load());
        throw first;
      }),
    );
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors).toEqual([first, expect.objectContaining({ message: expect.stringMatching(/seen\.json\.lock is not a regular file/) })]);
    expect((err as AggregateError).errors[0]).toBe(first);
    // What the session is told: the remedy first, then the release failure.
    expect(seenCacheProblem(err)).toMatch(/is damaged.*then delete the file\. Releasing the lock then failed too: .*seen\.json\.lock is not a regular file/);
  });

  test("a first error without a final period still reads as its own sentence", () => {
    const path = homeWithSeen();
    const err = thrownBy(() =>
      seenCacheStore(path).locked(() => {
        breakRelease(path);
        throw new Error("write failed");
      }),
    );
    expect((err as Error).message).toMatch(/^write failed\. Releasing the lock then failed too: .*is not a regular file/);
  });

  // Root ignores the mode, so there the unlink would succeed.
  test.skipIf(process.getuid?.() === 0)("a failed lock release after a successful function throws the release error", () => {
    const path = homeWithSeen();
    const home = dirname(path);
    try {
      // Read-only: the lock can still be read and checked, but not removed.
      const err = thrownBy(() => seenCacheStore(path).locked(() => chmodSync(home, 0o500)));
      expect(err).toMatchObject({ code: "EACCES", syscall: expect.stringMatching(/unlink|rm/) });
      expect(seenCacheProblem(err)).toContain("seen.json.lock");
    } finally {
      chmodSync(home, 0o700);
    }
  });

  test("a lock path that fails both the ownership check and the release is reported once", () => {
    const path = homeWithSeen();
    const err = thrownBy(() => seenCacheStore(path).locked(() => breakRelease(path)));
    expect(err).not.toBeInstanceOf(AggregateError);
    expect(seenCacheProblem(err)).toMatch(/^\S*seen\.json\.lock is not a regular file; every message is dropped until it is deleted\.$/);
  });

  test("a saved cache reloads round-trip, and pruned entries drop out of the file", () => {
    const path = homeWithSeen();
    const store = seenCacheStore(path);
    const before = new ReplayGuard(TTL, 100, store);
    before.admit("bob:m1", T0);
    before.admit("bob:m2", T0 + 10_000);
    const after = new ReplayGuard(TTL, 100, store);
    expect(after.admit("bob:m1", T0 + 20_000)).toBe("seen");
    expect(after.admit("bob:m2", T0 + 20_000)).toBe("seen");
    // Expired entries were pruned in memory, so a later save drops them from
    // the file too (both "bob:m1" and "bob:m2" expired by T0 + 2*TTL).
    after.admit("bob:m3", T0 + 2 * TTL);
    expect(cacheOf(path).entries).toEqual([["bob:m3", T0 + 2 * TTL + TTL]]);
  });
});
