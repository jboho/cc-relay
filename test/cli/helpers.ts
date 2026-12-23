import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../../src/cli/io.js";

// A stand-in nvm folder: each version's bin/node prints its version and, unless
// run with -p, its arguments. Returns each node's path.
export function fakeNvm(dir: string, versions: string[]): string[] {
  return versions.map((v) => {
    const bin = join(dir, "versions", "node", v, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "node"), `#!/bin/sh\necho ${v.slice(1)}\n[ "$1" = -p ] || printf '%s\\n' "$@"\n`, { mode: 0o755 });
    return join(bin, "node");
  });
}

export interface FakeIo extends Io {
  stdout: string[];
  stderr: string[];
  stop(): void;
}

export function fakeIo(home: string, extraEnv: NodeJS.ProcessEnv = {}): FakeIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  return {
    stdout,
    stderr,
    stop,
    out: (l) => stdout.push(l),
    err: (l) => stderr.push(l),
    env: { CC_RELAY_HOME: home, ...extraEnv },
    nodePath: "/usr/local/bin/node",
    cliPath: "/opt/cc-relay/dist/cli.js",
    until: () => stopped,
  };
}
