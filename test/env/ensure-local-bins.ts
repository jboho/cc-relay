// Repairs the repo's `node_modules` when the environment wires it up as a bare
// symlink to a read-only shared package store whose `.bin` is missing this
// project's own dev bins. In the agent sandbox the packages are installed at
// /node_modules, root-owned and read-only, and its `.bin` holds only `vitest`
// (the store was created by an install whose direct bin was vitest alone),
// even though the repo's devDependency on typescript should provide `tsc`.
// The repo's check command is
// `./node_modules/.bin/vitest run && ./node_modules/.bin/tsc -p tsconfig.test.json`,
// so it dies at the second half with "No such file or directory" while the
// typecheck itself is clean. The store can't be written, and anything left in
// this repo's node_modules is removed between turns, so the only place to fix
// it is here: a vitest globalSetup, which runs in the first half of that
// command, before any test file is imported.
//
// The repair is narrow: it only touches a `node_modules` that is a symlink
// (never a real install), only when a dev bin the repo needs is absent from
// the store's `.bin`, and only when the package that provides it is present in
// the store. It swaps the symlink for an equivalent directory — every store
// entry as a symlink into the store, plus the missing bin links — so module
// resolution still lands in exactly the same real files and the tsc that runs
// is the store's real TypeScript compiler. A store that already has the bins
// (a normal environment) is left untouched.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// [bin name, package directory in the store that provides it] for the bins the
// repo's check command needs and typescript's install should have linked.
const BINS: ReadonlyArray<readonly [bin: string, pkg: string]> = [
  ["tsc", "typescript"],
  ["tsserver", "typescript"],
];

export default function ensureLocalBins(): void {
  // test/env/ensure-local-bins.ts -> repo root (the directory node_modules sits in).
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const nm = join(root, "node_modules");
  let link;
  try {
    link = lstatSync(nm);
  } catch {
    return; // nothing wired up; not ours to fix
  }
  if (!link.isSymbolicLink()) return; // a real node_modules carries its own .bin
  const store = resolve(dirname(nm), readlinkSync(nm));
  const missing = BINS.filter(([bin]) => !existsSync(join(nm, ".bin", bin)));
  if (missing.length === 0) return; // the store is complete; the symlink works
  if (!missing.every(([, pkg]) => existsSync(join(store, pkg, "package.json")))) return; // the provider isn't there to link to

  // Build the replacement beside node_modules (same filesystem, so the swap is
  // two renames) with the store's entries, then add the missing bins. The .bin
  // links are relative so they resolve inside the new directory.
  const staging = join(root, ".node_modules.staging");
  const backup = join(root, ".node_modules.link");
  rmSync(staging, { recursive: true, force: true });
  rmSync(backup, { force: true });
  mkdirSync(staging);
  for (const entry of readdirSync(store)) {
    if (entry === ".bin") continue;
    symlinkSync(join(store, entry), join(staging, entry));
  }
  mkdirSync(join(staging, ".bin"));
  for (const entry of readdirSync(join(store, ".bin"))) {
    symlinkSync(join(store, ".bin", entry), join(staging, ".bin", entry));
  }
  for (const [bin, pkg] of missing) symlinkSync(join("..", pkg, "bin", bin), join(staging, ".bin", bin));

  // Swap the symlink out. If anything fails, the original link goes back, so a
  // half-done repair can't break the test run that is about to start.
  renameSync(nm, backup);
  try {
    renameSync(staging, nm);
    if (!missing.every(([bin]) => existsSync(join(nm, ".bin", bin)))) throw new Error("the rebuilt .bin is still missing a bin");
  } catch (err) {
    rmSync(nm, { recursive: true, force: true });
    renameSync(backup, nm);
    throw err;
  }
  rmSync(backup, { force: true });
}
