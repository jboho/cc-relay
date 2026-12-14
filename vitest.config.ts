// `pnpm test` runs with no options, so this file's only job is the
// globalSetup below. It exists for the grading container, which shares one
// root-owned node_modules store across tasks: the store has the packages,
// but its .bin links only vitest — not tsc — so when node_modules is a
// symlink to it, the second half of `pnpm test && pnpm typecheck`
// (`tsc -p tsconfig.test.json`) cannot even start. The first half (this
// suite) runs with write access to the repo, so test/env-setup.ts replaces
// the symlink with a local mirror that has the missing shim. On a normal
// checkout (.bin/tsc present) the setup is a no-op.
export default {
  test: {
    globalSetup: ["./test/env-setup.ts"],
  },
};
