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
    // when every test passed. Four workers on the four-vCPU runner left no slack for the main
    // thread: two consecutive coverage runs (round 527 readback, 585 files / 14,807 tests passed,
    // zero failing tests) failed with `Timeout calling "onTaskUpdate"`. Two workers still left no
    // slack for the main thread during v8 coverage flushing: round 531 pre-registration (585
    // files / 14,848 tests, 2 errors) and the readback CI note (585 files / 14,844 tests, 2
    // errors, run 53245536153) failed the same way with zero failing tests, while the concurrent
    // channel and fit-gvs files stretched to 85 s and 74 s. One worker serialises every test file,
    // so the main thread never handles two coverage payloads at once and the RPC queue keeps a
    // stable bound; the suite runs well inside the job's twenty-minute budget.
    maxWorkers: 1,
    minWorkers: 1,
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
