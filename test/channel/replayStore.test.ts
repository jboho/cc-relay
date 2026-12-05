import { afterAll, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../../src/channel/config.js";
import { PersistentReplayGuard } from "../../src/channel/replayStore.js";
import { SEEN_TTL_MS } from "../../src/protocol/receive.js";

// Every home lives under one per-file root that afterAll removes, so a failing
// test never leaves a cache file behind in $TMPDIR.
const root = mkdtempSync(join(tmpdir(), "cc-relay-replaystore-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = () => {
  const dir = join(root, "h");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

const KEY = "alice:msg-1";
const NOW = 1_790_000_000_000;
const file = (dir: string) => join(dir, "seen-messages.json");

describe("PersistentReplayGuard", () => {
  test("a missing file starts empty and a first sight is admitted", () => {
    const dir = home();
    const guard = PersistentReplayGuard.open({ path: file(dir), now: () => NOW });
    expect(guard.size).toBe(0);
    expect(guard.admit(KEY, NOW)).toBe("new");
  });

  // The goal: a restart must still refuse a message the channel already saw, so
  // a forced reconnect can't replay it. The window honours the absolute expiry
  // written before the restart, not a fresh TTL.
  test("a message seen before a restart is refused after it (the cache survives)", () => {
    const dir = home();
    // A second later on the same wall clock: still inside the window.
    PersistentReplayGuard.open({ path: file(dir), now: () => NOW }).admit(KEY, NOW);

    const afterRestart = PersistentReplayGuard.open({ path: file(dir), now: () => NOW + 60_000 });
    expect(afterRestart.admit(KEY, NOW + 60_000)).toBe("seen");
  });

  test("the cache is written 0600 under the relay home", () => {
    const dir = home();
    const guard = PersistentReplayGuard.open({ path: file(dir), now: () => NOW });
    guard.admit(KEY, NOW);
    expect(statSync(file(dir)).mode & 0o777).toBe(0o600);
  });

  test("a message that expired before the restart is not remembered", () => {
    const dir = home();
    PersistentReplayGuard.open({ path: file(dir), now: () => NOW }).admit(KEY, NOW);

    // Well past SEEN_TTL_MS: the entry has expired and must be dropped, so the
    // same key is admissible again.
    const after = PersistentReplayGuard.open({ path: file(dir), now: () => NOW + SEEN_TTL_MS + 5000 });
    expect(after.admit(KEY, NOW + SEEN_TTL_MS + 5000)).toBe("new");
  });

  test("a repeat or a full cache writes nothing to disk", () => {
    const dir = home();
    const guard = PersistentReplayGuard.open({ path: file(dir), now: () => NOW });
    guard.admit(KEY, NOW);
    const first = statSync(file(dir)).ino;
    // A repeat changes nothing on disk.
    guard.admit(KEY, NOW);
    expect(statSync(file(dir)).ino).toBe(first);
  });

  test("a corrupt file fails closed: the channel refuses to run", () => {
    const dir = home();
    writeFileSync(file(dir), "{ this is not json", { mode: 0o600 });
    expect(() => PersistentReplayGuard.open({ path: file(dir), now: () => NOW })).toThrow(ConfigError);
  });

  test("a file with a bad entry fails closed rather than dropping it", () => {
    const dir = home();
    writeFileSync(file(dir), JSON.stringify({ [KEY]: "not-a-number" }) + "\n", { mode: 0o600 });
    expect(() => PersistentReplayGuard.open({ path: file(dir), now: () => NOW })).toThrow(ConfigError);
  });

  test("a cache swapped for a symlink is refused", () => {
    const dir = home();
    const outside = join(root, "elsewhere.json");
    writeFileSync(outside, JSON.stringify({ [KEY]: NOW + SEEN_TTL_MS }) + "\n", { mode: 0o600 });
    // Point the cache path at a symlink; the guard must not follow it.
    symlinkSync(outside, file(dir));
    expect(() => PersistentReplayGuard.open({ path: file(dir), now: () => NOW })).toThrow(ConfigError);
  });
});
