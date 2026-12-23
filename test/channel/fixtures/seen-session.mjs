// One relay session's use of the seen cache, as its own process.
// argv: the compiled dist directory, the seen.json path, then a mode:
//   admit <count> <forward|backward>  admits k0..k<count-1> once told to start
//   hold                              takes the lock and never releases it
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
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
}

const guard = new ReplayGuard(600_000, 10_000, store);
const keys = Array.from({ length: Number(count) }, (_, i) => `k${i}`);
if (order === "backward") keys.reverse();
writeSync(1, "ready\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
const now = Date.now();
const admitted = keys.filter((key) => guard.admit(key, now) === "new");
writeSync(1, `${JSON.stringify(admitted)}\n`);
process.exit(0);
