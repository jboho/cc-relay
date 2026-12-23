import { type ChildProcessByStdio, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { ReplayGuard } from "../../src/protocol/replay.js";
import { seenCacheStore } from "../../src/channel/seen.js";
import { tempHomes } from "./helpers.js";

const ROOT = resolve(import.meta.dirname, "../..");
const SESSION = resolve(import.meta.dirname, "fixtures/seen-session.mjs");
const nextHome = tempHomes("seen-processes");

// Plain node can't run src/*.ts, and dist/ belongs to the e2e test, which may
// be rebuilding it right now, so this file compiles its own copy.
let dist: string;
beforeAll(() => {
  const build = nextHome();
  dist = join(build, "dist");
  mkdirSync(build);
  writeFileSync(join(build, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(join(ROOT, "node_modules"), join(build, "node_modules"));
  execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", join(ROOT, "tsconfig.json"), "--outDir", dist], { stdio: "pipe", timeout: 50_000 });
}, 60_000);

type Session = ChildProcessByStdio<Writable, Readable, null>;
const sessions: Session[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.kill("SIGKILL");
});

// Starts a session process; next() is its next line of output.
function session(path: string, ...args: string[]): { proc: Session; next: () => Promise<string>; exited: Promise<void> } {
  const proc: Session = spawn(process.execPath, [SESSION, dist, path, ...args], { stdio: ["pipe", "pipe", "inherit"] });
  sessions.push(proc);
  const exited = new Promise<void>((done) => proc.once("exit", () => done()));
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => {
    const line = await lines.next();
    if (line.done) throw new Error(`session ${proc.pid} ended early`);
    return line.value;
  };
  return { proc, next, exited };
}

function seenPath(): string {
  const home = nextHome();
  mkdirSync(home, { mode: 0o700 });
  return join(home, "seen.json");
}

describe("seenCacheStore across processes", () => {
  test("four sessions admitting the same messages at once admit each exactly once", async () => {
    const path = seenPath();
    const keys = Array.from({ length: 60 }, (_, i) => `k${i}`);
    // Two go forward and two backward, so each pair competes for the same key
    // and the pairs would lose each other's entries without the lock.
    const all = ["forward", "forward", "backward", "backward"].map((order) => session(path, "admit", String(keys.length), order));
    for (const s of all) expect(await s.next()).toBe("ready");
    // They also start by racing to clear a lock whose holder has exited.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${path}.lock`, `${dead}:gone`, { mode: 0o600 });

    // One start time for all: told one by one, the first could be done before
    // the last has begun.
    const startAt = Date.now() + 100;
    for (const s of all) s.proc.stdin.write(`${startAt}\n`);
    const runs = await Promise.all(all.map(async (s) => JSON.parse(await s.next()) as { admitted: string[]; start: number; end: number }));
    const admitted = runs.flatMap((r) => r.admitted);

    expect(admitted.sort()).toEqual([...keys].sort());
    // Without an overlap the sessions took turns and the lock wasn't tested.
    const [first, second] = [...runs].sort((a, b) => a.start - b.start);
    expect(second!.start).toBeLessThan(first!.end);
    const { entries } = JSON.parse(readFileSync(path, "utf8")) as { entries: [string, number][] };
    expect(entries.map(([key]) => key).sort()).toEqual([...keys].sort());
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(`${path}.lock.break`)).toBe(false);
  }, 30_000);

  test("a session killed while holding the lock blocks others only until it is gone", async () => {
    const path = seenPath();
    const holder = session(path, "hold");
    expect(await holder.next()).toBe("held");
    const guard = new ReplayGuard(600_000, 100, seenCacheStore(path, { lockWaitMs: 50 }));
    expect(() => guard.admit("bob:m1", Date.now())).toThrow(new RegExp(`\\(pid ${holder.proc.pid}\\) has held`));

    holder.proc.kill("SIGKILL");
    await holder.exited;
    expect(readFileSync(`${path}.lock`, "utf8")).toMatch(new RegExp(`^${holder.proc.pid}:`));
    expect(guard.admit("bob:m1", Date.now())).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(`${path}.lock.break`)).toBe(false);
  }, 30_000);
});
