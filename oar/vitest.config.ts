import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The engine's tail loop ticks on real timers; integration tests use
    // small intervals via config injection instead of fake timers.
    testTimeout: 30_000,
    hookTimeout: 15_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
