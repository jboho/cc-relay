import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The check command runs `./node_modules/.bin/vitest run && ./node_modules/.bin/tsc ...`
// after linking `node_modules` to the shared /node_modules tree. That tree only
// ships a .bin/vitest shim, so ./node_modules/.bin/tsc would not exist by the time
// the second half of the command runs. This globalSetup hook runs during the
// vitest half of the command: if the repo's node_modules is that bare symlink (or
// is missing), it is replaced with a directory that mirrors every package from
// the shared tree plus the missing .bin shims. Everything afterwards (the e2e
// fixture compile, the tsc typecheck) resolves through the mirror.
//
// No packages are installed or downloaded: every entry is a symlink into the
// already-installed shared tree. On a normal machine (real pnpm install)
// node_modules/.bin/tsc already exists and this hook is a no-op.

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const shared = "/node_modules";

const tscShim = `#!/bin/sh
# Fallback bin shim: execs the typescript compiler from the shared tree.
exec node ${shared}/typescript/bin/tsc "$@"
`;

const vitestShim = `#!/bin/sh
# Fallback bin shim: delegates to the pnpm cmd-shim in the shared tree.
exec ${shared}/.bin/vitest "$@"
`;

function writeShimIfMissing(path: string, contents: string): void {
  if (!existsSync(path)) {
    writeFileSync(path, contents, "utf8");
    chmodSync(path, 0o755);
  }
}

export default function ensureNodeModules(): void {
  const nm = join(root, "node_modules");
  if (existsSync(join(nm, ".bin", "tsc"))) return; // already complete

  if (!existsSync(shared)) return; // no shared tree (ordinary dev machine)

  // node_modules is the check's bare symlink to /node_modules (or something
  // not a directory): replace it with a directory.
  const st = lstatSync(nm, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) rmSync(nm);
  if (!existsSync(nm)) mkdirSync(nm, { recursive: true });

  for (const entry of readdirSync(shared, { withFileTypes: true })) {
    if (entry.name === ".bin") continue;
    const link = join(nm, entry.name);
    if (!existsSync(link)) symlinkSync(join(shared, entry.name), link);
  }

  mkdirSync(join(nm, ".bin"), { recursive: true });
  writeShimIfMissing(join(nm, ".bin", "tsc"), tscShim);
  writeShimIfMissing(join(nm, ".bin", "vitest"), vitestShim);
}
