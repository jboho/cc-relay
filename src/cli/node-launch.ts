// nvm keeps each version in $NVM_DIR/versions/node/vX.Y.Z and deletes the old
// one on upgrade, so a node path recorded at init stops working after the next
// `nvm install`.
const NVM_NODE = /^(.+\/versions\/node\/v(\d+)\.)\d+\.\d+\/bin\/node$/;

// Starts the newest installed version whose folder begins with $1. It doesn't
// go through nvm (`nvm-exec`), which refuses to run when an .npmrc in the
// current project sets a prefix, and leaves a Homebrew node first in PATH.
const NEWEST = `newest=$(printf '%s\\n' "$1"*/bin/node | sort -V | tail -n 1); shift; exec "$newest" "$@"`;
const SHELL = "/bin/sh";
const SHELL_ARGS = ["-c", NEWEST, "sh"];

export interface NodeLaunch {
  command: string;
  // Arguments that go before the cli path.
  prefix: string[];
  // For messages: which node this starts.
  node: string;
}

export function nodeLaunch(nodePath: string): NodeLaunch {
  const [, folder, major] = NVM_NODE.exec(nodePath) ?? [];
  if (!folder) return { command: nodePath, prefix: [], node: nodePath };
  return { command: SHELL, prefix: [...SHELL_ARGS, folder], node: `nvm's newest Node ${major}` };
}

// The major version and leading arguments of an entry nodeLaunch wrote for an
// nvm node, or null for any other entry.
export function parseNvmLaunch(command: string, args: unknown[]): { major: string; prefix: string[] } | null {
  const folder = args[SHELL_ARGS.length];
  if (command !== SHELL || SHELL_ARGS.some((arg, i) => args[i] !== arg) || typeof folder !== "string") return null;
  const major = /\/versions\/node\/v(\d+)\.$/.exec(folder)?.[1];
  return major ? { major, prefix: [...SHELL_ARGS, folder] } : null;
}

export function isNvmNode(nodePath: string): boolean {
  return NVM_NODE.test(nodePath);
}
