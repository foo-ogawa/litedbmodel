import { defineConfig } from 'vitest/config';
import path from 'path';

// @implements CI-1
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // scripts/check-ts-test-skips.mjs states this pattern INDEPENDENTLY and requires it to equal this
    // line, then globs it against the filesystem. Two statements that must agree is the mechanism: a
    // narrowing HERE leaves the gate finding files the run never reported (#220 C).
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
    },
    // Every test file and every test runs as one request: SQL runs only inside a request scope.
    setupFiles: ['test/helpers/request-scope.ts'],
    testTimeout: 60000,
    hookTimeout: 10000,
    pool: 'forks',
    fileParallelism: false,
  },
  resolve: {
    conditions: ['node'],
    alias: {
      // test/examples write the package name a user writes.
      litedbmodel: path.resolve(__dirname, 'src/index.ts'),
      // Resolve dynamic requires in DBHandler.ts
      './drivers/postgres': path.resolve(__dirname, 'src/drivers/postgres'),
      './drivers/sqlite': path.resolve(__dirname, 'src/drivers/sqlite'),
      './drivers/SqliteHelper': path.resolve(__dirname, 'src/drivers/SqliteHelper'),
      './drivers/PostgresHelper': path.resolve(__dirname, 'src/drivers/PostgresHelper'),
    },
  },
});

