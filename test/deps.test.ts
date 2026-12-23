import { existsSync, readdirSync, readFileSync } from "node:fs";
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
test("the lockfile has hasBin on every installed package that ships a command", () => {
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  const packages = lock.slice(lock.indexOf("\npackages:\n"), lock.indexOf("\nsnapshots:\n"));
  const flagged = new Set<string>();
  for (const block of packages.split("\n\n")) {
    const id = /^  '?([^'\s]+@[^'\s]+?)'?:$/m.exec(block)?.[1];
    if (id && /^    hasBin: true$/m.test(block)) flagged.add(id);
  }

  const store = new URL("../node_modules/.pnpm/", import.meta.url);
  const shipping = new Set<string>();
  for (const dir of readdirSync(store)) {
    // "<name>@<version>", with "/" in a scope written "+" and any peers after "_".
    const name = /^(@?[^@]+)@/.exec(dir)?.[1]?.replace("+", "/");
    const manifest = name && new URL(`${dir}/node_modules/${name}/package.json`, store);
    if (!manifest || !existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; version: string; bin?: unknown };
    if (pkg.bin) shipping.add(`${pkg.name}@${pkg.version}`);
  }

  expect([...shipping]).toContainEqual(expect.stringMatching(/^typescript@/));
  expect([...shipping].filter((id) => !flagged.has(id))).toEqual([]);
});
