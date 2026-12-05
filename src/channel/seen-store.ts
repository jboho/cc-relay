import { z } from "zod";
import { ConfigError, parseWith, paths, readJson, writeJsonAtomic } from "./config.js";
import { SEEN_TTL_MS } from "../protocol/receive.js";
import { ReplayGuard, SEEN_MAX_ENTRIES } from "../protocol/replay.js";

// The seen-message cache lives in this file (0600, owner-only) so a channel
// restart still refuses a message it already saw within the window. Anything
// that doesn't parse, or a file looser than 0600, is treated as damage: the
// cache fails closed (the channel refuses to start) rather than silently
// reopening the replay window an in-memory-only cache would leave open.
const SeenFile = z
  .object({ v: z.literal(1), entries: z.array(z.tuple([z.string().min(1), z.number().finite()])) })
  .strict();

// A missing file is the normal first-run case and starts empty; only a file
// that exists but is unreadable/invalid fails.
function loadEntries(path: string, now: number): (readonly [string, number])[] {
  const raw = readJson(path, "seen-message cache");
  if (raw === undefined) return [];
  const parsed = parseWith(SeenFile, raw, path, "seen-message cache");
  const entries = parsed.entries
    // Drop entries already expired at load time; they can't matter anymore.
    .filter(([, expiry]) => expiry > now)
    // ReplayGuard relies on insertion order matching expiry order, so restore
    // the file's entries oldest-expiry-first.
    .sort((a, b) => a[1] - b[1]);
  if (entries.length > SEEN_MAX_ENTRIES) {
    throw new ConfigError(`seen-message cache ${path} holds ${entries.length} entries (max ${SEEN_MAX_ENTRIES}); refusing to start with a damaged cache`, "invalid");
  }
  return entries;
}

export function seenReplayGuard(home: string, now: number): ReplayGuard {
  const path = paths(home).seen;
  const initial = loadEntries(path, now);
  return new ReplayGuard(SEEN_TTL_MS, SEEN_MAX_ENTRIES, {
    initial,
    // Rewritten on every admission: inbound volume is tiny (the hub allows 30
    // messages a minute), and writeJsonAtomic writes a fresh 0600 file, so the
    // cache on disk is never looser than 0600 and never half-written.
    persist: (entries) => writeJsonAtomic(path, { v: 1, entries: [...entries] }),
  });
}
