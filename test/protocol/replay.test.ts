import { describe, expect, test } from "vitest";
import { ReplayGuard } from "../../src/protocol/replay.js";

describe("ReplayGuard", () => {
  test("accepts once, rejects repeats within the TTL", () => {
    const guard = new ReplayGuard(1000);
    expect(guard.checkAndRemember("a", 0)).toBe(true);
    expect(guard.checkAndRemember("a", 999)).toBe(false);
    expect(guard.checkAndRemember("b", 999)).toBe(true);
  });

  test("forgets keys after the TTL and prunes them", () => {
    const guard = new ReplayGuard(1000);
    guard.checkAndRemember("a", 0);
    expect(guard.checkAndRemember("a", 1000)).toBe(true);
    expect(guard.size).toBe(1);
  });

  test("fails closed when full instead of evicting live entries", () => {
    const guard = new ReplayGuard(1000, 2);
    expect(guard.checkAndRemember("a", 0)).toBe(true);
    expect(guard.checkAndRemember("b", 0)).toBe(true);
    expect(guard.checkAndRemember("c", 0)).toBe(false);
    expect(guard.checkAndRemember("a", 1)).toBe(false);
    expect(guard.checkAndRemember("c", 1000)).toBe(true);
  });

  test("rejects a non-finite or non-positive ttlMs", () => {
    // A NaN/zero/negative TTL would silently disable the replay window
    // (every entry expires immediately, or the prune math breaks), which is
    // a local wiring bug, not something to fail open on.
    expect(() => new ReplayGuard(Number.NaN)).toThrow(RangeError);
    expect(() => new ReplayGuard(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => new ReplayGuard(0)).toThrow(RangeError);
    expect(() => new ReplayGuard(-1)).toThrow(RangeError);
  });

  test("rejects a non-positive or non-integer maxEntries", () => {
    expect(() => new ReplayGuard(1000, 0)).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, -1)).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, 1.5)).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, Number.NaN)).toThrow(RangeError);
  });

  test("has() answers without recording anything", () => {
    const guard = new ReplayGuard(1000);
    expect(guard.has("a", 0)).toBe(false);
    expect(guard.size).toBe(0);
    expect(guard.checkAndRemember("a", 0)).toBe(true);
    expect(guard.has("a", 1)).toBe(true);
    expect(guard.has("b", 1)).toBe(false);
    expect(guard.size).toBe(1);
    // After the TTL the peek prunes the entry like admit would, so a caller
    // that peeks then admits isn't left with a stale "seen".
    expect(guard.has("a", 1001)).toBe(false);
    expect(guard.admit("a", 1001)).toBe("new");
  });

  test("admit tells a repeat apart from a full cache", () => {
    const guard = new ReplayGuard(1000, 1);
    expect(guard.admit("a", 0)).toBe("new");
    expect(guard.admit("a", 1)).toBe("seen");
    expect(guard.admit("b", 1)).toBe("full");
    expect(guard.admit("b", 1000)).toBe("new");
  });
});

test("an expired entry stuck behind a later-expiring one does not make the cache full", () => {
  // The clock went back between the two admits, so "a" expires before "x"
  // and prune(), which stops at the first live entry, keeps it.
  const guard = new ReplayGuard(1000, 2);
  expect(guard.admit("x", 5000)).toBe("new");
  expect(guard.admit("a", 0)).toBe("new");
  expect(guard.admit("b", 1500)).toBe("new");
});

describe("ReplayGuard with a store", () => {
  // A stand-in for the on-disk cache in test/channel/seen.test.ts, here so
  // the guard's own store contract is exercised without the file layer.
  function memoryStore(entries: [string, number][] = []) {
    let current: [string, number][] = entries;
    const saved: [string, number][][] = [];
    return {
      store: {
        load: () => current,
        save: (e: readonly [string, number][]) => {
          saved.push([...e]);
          current = [...e];
        },
      },
      saved,
    };
  }
  const noopSave = () => {};

  test("restores the cache on construction and keeps refusing replays after a restart", () => {
    const { store } = memoryStore([]);
    const before = new ReplayGuard(1000, 100, store);
    expect(before.admit("a", 0)).toBe("new");
    expect(before.admit("b", 100)).toBe("new");
    const after = new ReplayGuard(1000, 100, store);
    expect(after.admit("a", 200)).toBe("seen");
    expect(after.admit("b", 200)).toBe("seen");
    expect(after.admit("c", 200)).toBe("new");
  });

  test("saves only when a new key is admitted", () => {
    const { store, saved } = memoryStore([]);
    const guard = new ReplayGuard(1000, 100, store);
    expect(guard.admit("a", 0)).toBe("new");
    expect(saved).toHaveLength(1);
    expect(guard.admit("a", 10)).toBe("seen"); // no new save
    expect(guard.admit("a", 1001)).toBe("new"); // expired, re-admitted: saved
    expect(guard.admit("b", 1001)).toBe("new");
    expect(saved).toHaveLength(3);
    expect(saved[2]).toEqual([[
      "a",
      2001,
    ], ["b", 2001]] as [string, number][]);
  });

  test("an expired restored entry is pruned and does not count against capacity", () => {
    const { store } = memoryStore([["a", 500]]);
    const guard = new ReplayGuard(1000, 1, store);
    // maxEntries is 1, but "a" expires at 500, so at now=1000 the map is
    // empty after prune and "b" fits.
    expect(guard.admit("b", 1000)).toBe("new");
  });

  test("re-reads the store on every admit, so a key another writer saved is refused", () => {
    const { store } = memoryStore([]);
    const one = new ReplayGuard(1000, 100, store);
    const two = new ReplayGuard(1000, 100, store);
    expect(one.admit("a", 0)).toBe("new");
    expect(two.admit("a", 10)).toBe("seen");
    expect(two.admit("b", 20)).toBe("new");
    expect(one.admit("b", 30)).toBe("seen");
  });

  test.each([
    ["without a lock", false],
    ["with a lock", true],
  ])("has() re-reads the store %s, so a key another writer saved is seen", (_name, withLock) => {
    const { store } = memoryStore([]);
    const calls: string[] = [];
    const logged = { ...store, load: () => (calls.push("load"), store.load()) };
    const shared = withLock
      ? {
          ...logged,
          locked: <T>(fn: () => T): T => {
            calls.push("lock");
            const r = fn();
            calls.push("unlock");
            return r;
          },
        }
      : logged;
    const one = new ReplayGuard(1000, 100, shared);
    const two = new ReplayGuard(1000, 100, shared);
    expect(one.admit("a", 0)).toBe("new");
    calls.length = 0;
    expect(two.has("a", 10)).toBe(true);
    expect(calls).toEqual(withLock ? ["lock", "load", "unlock"] : ["load"]);
  });

  test("runs the load, check and save inside the store's lock", () => {
    const calls: string[] = [];
    const guard = new ReplayGuard(1000, 100, {
      load: () => (calls.push("load"), []),
      save: () => void calls.push("save"),
      locked: (fn) => {
        calls.push("lock");
        const r = fn();
        calls.push("unlock");
        return r;
      },
    });
    calls.length = 0;
    expect(guard.admit("a", 0)).toBe("new");
    expect(calls).toEqual(["lock", "load", "save", "unlock"]);
  });

  test("refuses to start from a store that holds more keys than maxEntries", () => {
    expect(() => new ReplayGuard(1000, 1, { load: () => [["a", 2000], ["b", 2000]], save: noopSave })).toThrow(RangeError);
  });

  test("refuses a store whose load() returns malformed entries", () => {
    expect(() => new ReplayGuard(1000, 100, { load: () => [["a", NaN]], save: noopSave })).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, 100, { load: () => [["", 100]], save: noopSave })).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, 100, { load: () => [["a"] as unknown as [string, number]], save: noopSave })).toThrow(RangeError);
    expect(() => new ReplayGuard(1000, 100, { load: () => "not pairs" as unknown as [string, number][], save: noopSave })).toThrow(RangeError);
  });

  test("a failed save makes admit throw, so the message is dropped rather than delivered unremembered", () => {
    const guard = new ReplayGuard(1000, 100, {
      load: () => [],
      save: () => {
        throw new Error("disk full");
      },
    });
    expect(() => guard.admit("a", 0)).toThrow(/disk full/);
  });
});
