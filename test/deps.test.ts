import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

// Every runtime dependency is attack surface on both machines (R15), and none
// of these advertise anything over mDNS/Bonjour. Adding one is a design
// decision: update this list in the same commit, with the reason.
const ALLOWED = ["@modelcontextprotocol/sdk", "tweetnacl", "ws", "zod"];

test("runtime dependencies stay within the allowlist", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const runtime = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ];
  expect(runtime.filter((name) => !ALLOWED.includes(name))).toEqual([]);
});

test("tweetnacl is pinned to an exact version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies: Record<string, string>;
  };
  expect(pkg.dependencies.tweetnacl).toMatch(/^\d+\.\d+\.\d+$/);
});

// pnpm links node_modules/.bin from hasBin in the lockfile, so a package that
// loses the flag loses its command on the next fresh install (`tsc`, once).
// Lockfile writes through safe-pnpm can drop it: jboho/safe-pnpm issue 169.
test("the lockfile has hasBin on every package that ships a command", () => {
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  const packages = lock.slice(lock.indexOf("\npackages:\n") + "\npackages:\n".length, lock.indexOf("\nsnapshots:\n"));
  const entries = packages.split("\n\n").filter((block) => block.trim() !== "");
  const store = new URL("../node_modules/.pnpm/", import.meta.url);
  const installed = readdirSync(store);

  const shipping: string[] = [];
  const unflagged: string[] = [];
  const missing: string[] = [];
  for (const entry of entries) {
    const [, name, version] = /^\s*'?(@?[^@'\s]+)@([^'\s]+?)'?:\n/.exec(entry) ?? [];
    if (!name || !version) throw new Error(`can't read the lockfile entry: ${entry}`);
    // The store directory is "<name>@<version>", with "/" written "+", then
    // "_<peers>" if the package has any.
    const id = `${name.replace("/", "+")}@${version}`;
    const dir = installed.find((d) => d === id || d.startsWith(`${id}_`));
    if (!dir) {
      // Builds for other platforms are in the lockfile but not installed.
      if (!/^    (os|cpu|libc): /m.test(entry)) missing.push(id);
      continue;
    }
    const pkg = JSON.parse(readFileSync(new URL(`${dir}/node_modules/${name}/package.json`, store), "utf8")) as { bin?: unknown };
    if (!pkg.bin) continue;
    shipping.push(name);
    if (!/^    hasBin: true$/m.test(entry)) unflagged.push(id);
  }

  expect(missing).toEqual([]);
  expect(shipping).toContain("typescript");
  expect(unflagged).toEqual([]);
});
