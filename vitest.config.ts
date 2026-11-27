import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"],
    // Les tests partagent une même base : on les exécute l'un après l'autre
    fileParallelism: false,
    hookTimeout: 20_000,
  },
});
