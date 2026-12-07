import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each CLI test spawns real child processes through tsx; on a loaded phone
    // 5s is marginal. 15s still fails fast on a genuine hang.
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
