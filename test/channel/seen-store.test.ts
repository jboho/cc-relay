import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfigError, paths, relayHome } from "../../src/channel/config.js";
import { SEEN_TTL_MS } from "../../src/protocol/receive.js";
import { seenReplayGuard } from "../../src/channel/seen-store.js";

const NOW = 1_790_000_000_000;

let home: string;
const env = { CC_RELAY_HOME: "" };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cc-relay-seen-"));
  env.CC_RELAY_HOME = home;
});

afterEach(() => {
  // The tests themselves check 0600 modes; give the temp dir back to the OS.
  chmodSync(home, 0o700);
});

describe("seen-message cache file", () => {
  test("a missing file starts empty and the cache is written on first admission", () => {
    const guard = seenReplayGuard(relayHome(env), NOW);
    expect(guard.admit("peer1:m1", NOW)).toBe("new");
    const file = JSON.parse(readFileSync(paths(home).seen, "utf8"));
    expect(file).toEqual({ v: 1, entries: [["peer1:m1", NOW + SEEN_TTL_MS]] });
    const mode = statSync(paths(home).seen).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("a restarted guard refuses a message the previous process saw", () => {
    const first = seenReplayGuard(relayHome(env), NOW);
    expect(first.admit("peer1:m1", NOW)).toBe("new");
    // Simulate the restart: a fresh guard over the same home.
    const second = seenReplayGuard(relayHome(env), NOW + 1000);
    expect(second.admit("peer1:m1", NOW + 1000)).toBe("seen");
    expect(second.admit("peer1:m2", NOW + 1000)).toBe("new");
  });

  test("entries older than the window are forgotten on reload", () => {
    const first = seenReplayGuard(relayHome(env), NOW);
    first.admit("peer1:m1", NOW);
    // The entry expires well before this reload.
    const reloaded = seenReplayGuard(relayHome(env), NOW + SEEN_TTL_MS + 1);
    expect(reloaded.admit("peer1:m1", NOW + SEEN_TTL_MS + 1)).toBe("new");
  });

  test("a damaged cache file fails closed instead of opening the replay window", () => {
    mkdirSync(join(home), { recursive: true });
    writeFileSync(paths(home).seen, "{not json", { mode: 0o600 });
    expect(() => seenReplayGuard(relayHome(env), NOW)).toThrow(ConfigError);
  });

  test("a cache file with the wrong shape fails closed", () => {
    writeFileSync(paths(home).seen, JSON.stringify({ v: 2, entries: [] }), { mode: 0o600 });
    expect(() => seenReplayGuard(relayHome(env), NOW)).toThrow(ConfigError);
  });

  test("a cache file looser than 0600 is refused", () => {
    const guard = seenReplayGuard(relayHome(env), NOW);
    guard.admit("peer1:m1", NOW);
    chmodSync(paths(home).seen, 0o644);
    expect(() => seenReplayGuard(relayHome(env), NOW + 1)).toThrow(ConfigError);
  });
});
