import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/{mobile,companion}/bench/*.stress.ts",
      "apps/mobile/tests/server-resilience.test.ts",
      "apps/mobile/tests/runtime-cold-start.test.ts",
    ],
    exclude: ["references/**", "**/node_modules/**", "**/dist/**"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
