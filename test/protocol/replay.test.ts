import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { PersistedReplayGuard, ReplayGuard } from "../../src/protocol/replay.js";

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

  test("admit tells a repeat apart from a full cache", () => {
    const guard = new ReplayGuard(1000, 1);
    expect(guard.admit("a", 0)).toBe("new");
    expect(guard.admit("a", 1)).toBe("seen");
    expect(guard.admit("b", 1)).toBe("full");
    expect(guard.admit("b", 1000)).toBe("new");
  });
});

function tempSeen(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cc-relay-test-${prefix}-`));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "seen.json");
}

describe("PersistedReplayGuard", () => {
  test("a missing file starts empty and creates the file on first admit", () => {
    const path = tempSeen("missing");
    const guard = new PersistedReplayGuard(path, 1000);
    expect(guard.size).toBe(0);
    expect(guard.checkAndRemember("a", 0)).toBe(true);
    // File should now exist
    const content = JSON.parse(readFileSync(path, "utf8"));
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(1);
    expect(content[0]).toMatchObject({ key: "a", expiry: 1000 });
  });

  test("a new guard loaded from file refuses a previously seen key", () => {
    const path = tempSeen("load");
    const first = new PersistedReplayGuard(path, 5000);
    expect(first.checkAndRemember("a", 1000)).toBe(true);
    expect(first.checkAndRemember("b", 1000)).toBe(true);
    first.checkAndRemember("c", 1000);
    expect(first.size).toBe(3);

    // Second guard reads the same file
    const second = new PersistedReplayGuard(path, 5000);
    expect(second.size).toBe(3);
    expect(second.checkAndRemember("a", 1000)).toBe(false); // seen
    expect(second.checkAndRemember("b", 1000)).toBe(false); // seen
    expect(second.checkAndRemember("c", 1000)).toBe(false); // seen
    expect(second.checkAndRemember("d", 1000)).toBe(true);  // new
  });

  test("expired entries are pruned on the first admit call", () => {
    const path = tempSeen("expired");
    // Write an expired entry directly
    writeFileSync(path, JSON.stringify([{ key: "old-key", expiry: 500 }]), { mode: 0o600 });
    const guard = new PersistedReplayGuard(path, 5000);
    // Loaded but not yet pruned; size includes the expired entry
    expect(guard.size).toBe(1);
    // admit() calls prune(1000) which removes expiry <= 1000
    expect(guard.checkAndRemember("old-key", 1000)).toBe(true); // fresh admit
    expect(guard.size).toBe(1); // the old entry was pruned and the new one added
  });

  test("a damaged file (invalid JSON) starts empty", () => {
    const path = tempSeen("damaged");
    writeFileSync(path, "not json", { mode: 0o600 });
    const guard = new PersistedReplayGuard(path, 5000);
    expect(guard.size).toBe(0);
    expect(guard.checkAndRemember("a", 1000)).toBe(true);
  });

  test("a damaged file (wrong shape) starts empty", () => {
    const path = tempSeen("shape");
    writeFileSync(path, JSON.stringify({ not: "an array" }), { mode: 0o600 });
    const guard = new PersistedReplayGuard(path, 5000);
    expect(guard.size).toBe(0);
    expect(guard.checkAndRemember("a", 1000)).toBe(true);
  });

  test("a damaged file (malformed entries) skips bad entries", () => {
    const path = tempSeen("malformed");
    writeFileSync(
      path,
      JSON.stringify([
        { key: "good", expiry: 100000 },
        { key: 123, expiry: 100000 },
        { key: "missing-expiry" },
        null,
        "string",
      ]),
      { mode: 0o600 },
    );
    const guard = new PersistedReplayGuard(path, 5000);
    expect(guard.size).toBe(1);
    expect(guard.checkAndRemember("good", 500)).toBe(false); // seen from file
    expect(guard.checkAndRemember("new-key", 500)).toBe(true);
  });

  test("a non-expired entry from a previous instance is refused (cross-instance replay protection)", () => {
    const path = tempSeen("cross");
    const first = new PersistedReplayGuard(path, 10_000);
    expect(first.checkAndRemember("alice:msg1", 1000)).toBe(true);

    // Simulate a restart: new guard, same file
    const second = new PersistedReplayGuard(path, 10_000);
    expect(second.checkAndRemember("alice:msg1", 1000)).toBe(false);
  });

  test("admit saves on every new entry", () => {
    const path = tempSeen("save-each");
    const guard = new PersistedReplayGuard(path, 5000);
    expect(guard.admit("a", 0)).toBe("new");
    expect(guard.admit("a", 1)).toBe("seen"); // no save on repeat
    expect(guard.admit("b", 1)).toBe("new"); // saves
    expect(guard.admit("c", 1)).toBe("new"); // saves

    // Reload: should have 3 entries
    const reloaded = new PersistedReplayGuard(path, 5000);
    expect(reloaded.size).toBe(3);
  });
});
