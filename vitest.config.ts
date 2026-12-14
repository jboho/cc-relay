import { defineConfig } from "vitest/config";

// globalSetup repairs the environment before any test file loads: in the
// check environment node_modules is a plain symlink to the shared
// /node_modules tree, which ships no .bin/tsc (see test/setup/ensure-node-modules.ts).
export default defineConfig({
  test: {
    globalSetup: ["./test/setup/ensure-node-modules.ts"],
  },
});
