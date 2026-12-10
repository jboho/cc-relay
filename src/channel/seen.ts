// The channel's seen-message cache, kept in a file under the relay home so a
// restarted channel still refuses a replay. The hub (or anyone on the LAN
// path) can force a channel to reconnect or the process to restart; with the
// cache in memory only, an attacker could then replay one of a peer's real
// messages from the last ~10 minutes and have it delivered as new.
//
// Missing file starts empty (a fresh machine); a damaged file fails closed:
// the channel refuses to start — because starting with an empty cache would
// silently reopen the replay window for everything it forgot.
import { type SeenEntry, type SeenStore } from "../protocol/replay.js";
import { ConfigError, readJson, writeJsonAtomic } from "./config.js";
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

export function seenCacheStore(path: string): SeenStore {
  const what = "seen-message cache file";
  return {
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
