import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const { version, dependencies } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version: string;
  dependencies: Record<string, string>;
};
const NOT_COPIED = ["node_modules", ".git", "dist"].map((name) => join(ROOT, name));

// Packs a copy: packing deletes and rebuilds dist/, which the e2e test may be
// running from at the same time.
let work: string;
let unpacked: string;

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "cc-relay-pack-")));
  const repo = join(work, "repo");
  cpSync(ROOT, repo, { recursive: true, filter: (path) => !NOT_COPIED.includes(path) });
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  mkdirSync(join(repo, "dist"));
  writeFileSync(join(repo, "dist", "left-over.js"), "");
  execFileSync("npm", ["pack", "--pack-destination", work], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
      npm_config_cache: join(work, "cache"),
      npm_config_update_notifier: "false",
    },
    stdio: "pipe",
    timeout: 50_000,
  });
  execFileSync("tar", ["-xzf", join(work, `cc-relay-${version}.tgz`), "-C", work]);
  unpacked = join(work, "package");
}, 60_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));

test("the package holds a fresh build of src, and nothing else from the repo", () => {
  const built = filesIn(join(ROOT, "src"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join("dist", f.replace(/\.ts$/, ".js")));
  expect(filesIn(unpacked).sort()).toEqual([...built, "LICENSE", "README.md", "package.json"].sort());
});

test("the packed cli runs with only its declared dependencies, and reports the package's version", () => {
  expect(existsSync(join(unpacked, "node_modules"))).toBe(false);
  for (const name of Object.keys(dependencies)) {
    const link = join(unpacked, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", name), link);
  }
  const out = execFileSync(process.execPath, [join(unpacked, "dist/cli.js"), "--version"], { encoding: "utf8", timeout: 20_000 });
  expect(out).toBe(`${version}\n`);
}, 30_000);
