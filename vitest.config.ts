import { defineConfig } from "vitest/config";

// test/env/ensure-local-bins.ts repairs a `node_modules` that is a bare symlink
// to a read-only shared store missing the project's dev bins (tsc); see its
// header comment. It runs before any test file is imported, and does nothing
// in an environment whose node_modules is complete.
export default defineConfig({
  test: {
    globalSetup: ["./test/env/ensure-local-bins.ts"],
  },
});
