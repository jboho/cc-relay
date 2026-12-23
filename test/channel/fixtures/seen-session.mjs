// One relay session's use of the seen cache, as its own process.
// argv: the compiled dist directory, the seen.json path, then a mode:
//   admit <count> <forward|backward>  admits k0..k<count-1> at the clock time (ms) read from stdin
//   hold                              takes the lock and keeps it (60 s at most,
//                                     so a crashed test run leaves no process)
import { writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, path, mode, count, order] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(join(dist, file)).href);
const { seenCacheStore } = await load("channel/seen.js");
const { ReplayGuard } = await load("protocol/replay.js");

// Far above the 2 s default: a loaded machine must not turn a slow turn at the
// lock into a dropped message, which is correct behavior but not under test.
const store = seenCacheStore(path, { lockWaitMs: 20_000 });

if (mode === "hold") {
  store.locked(() => {
    writeSync(1, "held\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  });
  process.exit(0);
}

const guard = new ReplayGuard(600_000, 10_000, store);
const keys = Array.from({ length: Number(count) }, (_, i) => `k${i}`);
if (order === "backward") keys.reverse();
writeSync(1, "ready\n");
const startAt = Number(await new Promise((resolve) => process.stdin.once("data", resolve)));
while (Date.now() < startAt);
const start = performance.timeOrigin + performance.now();
const admitted = keys.filter((key) => guard.admit(key, startAt) === "new");
const end = performance.timeOrigin + performance.now();
writeSync(1, `${JSON.stringify({ admitted, start, end })}\n`);
process.exit(0);
