import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

// `packages/cli/src/main.ts` reads its version from `__PACKAGE_VERSION__`, which `tsup.config.ts`
// inlines from the manifest at build time. Tests run the TypeScript source directly, so the same
// constant is defined here from the same manifest; no test hard-codes the version.
const cliManifest = JSON.parse(readFileSync(new URL('./packages/cli/package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  plugins: [tsconfigPaths()],
  define: { __PACKAGE_VERSION__: JSON.stringify(cliManifest.version) },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Bound worker parallelism. The suite spawns real Python renderer processes in a few files;
    // with the default (one worker per CPU) the main thread's `onTaskUpdate` RPC queue can exceed
    // vitest's internal timeout under load, which surfaced as intermittent "Unhandled Error" even
    // when every test passed. Four workers still run the suite concurrently but keeps the RPC
    // queue — and the number of simultaneous matplotlib imports — within a stable bound.
    maxWorkers: 4,
    minWorkers: 2,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'json'],
      reportsDirectory: 'coverage',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['**/*.d.ts'],
      thresholds: {
        statements: 95,
        branches: 95,
        functions: 95,
        lines: 95,
      },
    },
  },
});
