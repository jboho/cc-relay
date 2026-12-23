import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { isNvmNode, nodeLaunch, parseNvmLaunch } from "../../src/cli/node-launch.js";
import { tempHomes } from "../channel/helpers.js";
import { fakeNvm } from "./helpers.js";

const nextDir = tempHomes("node-launch");

describe("nodeLaunch", () => {
  test("an nvm node starts the newest installed version of its major, whatever PATH and .npmrc say", () => {
    const dir = join(nextDir(), "my nvm");
    const [node] = fakeNvm(dir, ["v22.9.0", "v22.13.1", "v22.13.0", "v24.15.0", "v2.99.0"]);
    const project = nextDir();
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(project, ".npmrc"), "prefix=/tmp/x\n");
    for (const name of ["node", "sort", "tail"]) writeFileSync(join(project, name), "#!/bin/sh\necho decoy\n", { mode: 0o755 });
    const launch = nodeLaunch(node ?? "");
    expect(launch.node).toBe("nvm's newest Node 22");
    const out = execFileSync(launch.command, [...launch.prefix, "/a b/cli.js", "channel"], {
      cwd: project,
      encoding: "utf8",
      env: { PATH: project, npm_config_prefix: "/tmp/x" },
    });
    expect(out).toBe("22.13.1\n/a b/cli.js\nchannel\n");
  });

  test.each(["/usr/local/bin/node", "/opt/homebrew/bin/node", "/x/versions/node/v22.1.0-rc.1/bin/node"])(
    "%s keeps the full path",
    (node) => {
      expect(nodeLaunch(node)).toEqual({ command: node, prefix: [], node });
    },
  );
});

describe("parseNvmLaunch", () => {
  const { command, prefix } = nodeLaunch("/n/versions/node/v22.13.1/bin/node");

  test("reads back what nodeLaunch wrote", () => {
    expect(parseNvmLaunch(command, [...prefix, "/cli.js", "channel"])).toMatchObject({ major: "22", prefix });
  });

  test.each<[string, string, unknown[]]>([
    ["another command", "/bin/bash", prefix],
    ["another script", command, ["-c", "exec node", ...prefix.slice(2)]],
    ["a folder that names no major version", command, [...prefix.slice(0, 3), "/n/versions/node/v"]],
    ["no arguments", command, []],
  ])("rejects %s", (_, cmd, args) => {
    expect(parseNvmLaunch(cmd, args)).toBeNull();
  });
});

test("isNvmNode recognises only nvm's version folders", () => {
  expect(isNvmNode("/Users/you/.nvm/versions/node/v22.13.1/bin/node")).toBe(true);
  expect(isNvmNode("/opt/homebrew/bin/node")).toBe(false);
});
