import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ReplayGuard } from "../../src/protocol/replay.js";
import { seenCacheStore } from "../../src/channel/seen.js";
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
    writeFileSync(`${path}.lock`, "1:other", { mode: 0o600 });
    // Backdate only as far back as pid 1 has been running, so the lock is old
    // while its holder still provably started before the write.
    const boot = pidStart(1);
    const age = boot === undefined ? 60_000 : Math.min(60_000, (Date.now() - boot) / 2);
    const old = new Date(Date.now() - age);
    utimesSync(`${path}.lock`, old, old);
    expect(() => guard.admit("bob:m1", T0)).toThrow(new RegExp(`another relay session for this identity \\(pid 1\\) has held`));
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe("1:other");
  });

  test("a reused pid is still detected when the user's locale isn't English", () => {
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
    // Under this locale ps prints "Sa. 19 Dez." where the store expects "Sat Dec 19".
    process.env.LANG = process.env.LC_ALL = "de_DE.UTF-8";
    try {
      const path = homeWithSeen();
      const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
      const pid = runningProcess();
      writeFileSync(`${path}.lock`, `${pid}:other`, { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      utimesSync(`${path}.lock`, old, old);
      expect(guard.admit("bob:m1", T0)).toBe("new");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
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
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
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
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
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
