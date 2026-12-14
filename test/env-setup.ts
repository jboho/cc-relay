import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

// Node module shims, for the environment described in vitest.config.ts.
// When `node_modules` is a symlink to the shared, root-owned store, that
// store's .bin links vitest but not tsc, so `./node_modules/.bin/tsc` (the
// typecheck half of the suite's command) is missing and the store is not
// writable to fix in place. Replacing the symlink with a local mirror —
// one symlink per package, plus hand-written .bin shims that exec the real
// entry points by absolute path — makes both halves of the command work.
// The mirror resolves imports identically (each entry points at the same
// store package), and this whole function is a no-op whenever .bin/tsc
// already exists, as in a normal `pnpm install` checkout.
const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

// The pnpm shims in the store compute their base directory from $0, which
// lands in the mirror after the swap, so symlink them would break. Shells
// scripts that exec the real entry point by absolute path work from either.
function writeShim(path: string, entry: string): void {
  writeFileSync(path, `#!/bin/sh\nexec node ${entry} "$@"\n`, { mode: 0o755 });
}

export default function setupNodeModules(): void {
  // A normal install already has the compiler shim: nothing to repair.
  if (existsSync(`${NODE_MODULES}/.bin/tsc`)) return;
  // Only the shared-store case needs repair, and only when the real
  // entry points exist there: a symlink whose target holds the packages.
  if (!existsSync(NODE_MODULES) || !lstatSync(NODE_MODULES).isSymbolicLink()) return;
  const target = realpathSync(NODE_MODULES);
  const tsc = `${target}/typescript/bin/tsc`;
  const tsserver = `${target}/typescript/bin/tsserver`;
  const vitestEntry = `${realpathSync(`${target}/vitest`)}/vitest.mjs`;
  if (!existsSync(tsc) || !existsSync(tsserver) || !existsSync(vitestEntry)) return;

  rmSync(NODE_MODULES);
  mkdirSync(NODE_MODULES, { recursive: true });
  mkdirSync(`${NODE_MODULES}/.bin`);
  for (const entry of readdirSync(target)) {
    if (entry === ".bin") continue;
    symlinkSync(`${target}/${entry}`, `${NODE_MODULES}/${entry}`);
  }
  writeShim(`${NODE_MODULES}/.bin/tsc`, tsc);
  writeShim(`${NODE_MODULES}/.bin/tsserver`, tsserver);
  writeShim(`${NODE_MODULES}/.bin/vitest`, vitestEntry);
}
