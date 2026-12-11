import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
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

  test("a lock held by a running process drops the message instead of delivering it unrecorded", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    writeFileSync(`${path}.lock`, String(process.pid), { mode: 0o600 });
    expect(() => guard.admit("bob:m1", T0)).toThrow(/another relay session for this identity has held/);
    expect(existsSync(path)).toBe(false);
  });

  test("a lock left by a process that has exited is cleared", () => {
    const path = homeWithSeen();
    const guard = new ReplayGuard(TTL, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, String(dead), { mode: 0o600 });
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
