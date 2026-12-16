import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Without an explicit exclude, vitest also picked up the COMPILED tests in
// dist/__tests__: every suite ran twice, and stale tests from an older build
// kept passing long after their source was deleted — which made the reported
// test count drift with whatever happened to be in dist/.
export default defineConfig({
  test: {
    // `oab remote set` stores a shared registry and its token under the config
    // dir. A test that builds a client with defaults must never find it.
    env: { XDG_CONFIG_HOME: join(tmpdir(), "oab-vitest-config") },
    include: ["src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "dist/**", "dashboard/**"],
  },
});
