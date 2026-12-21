import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/**/*.integration.test.ts', 'node_modules/**'],
    environment: 'node',
    setupFiles: ['./tests/setup-polyfills.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // The vendored SRP subset is pinned upstream code, never edited here.
      exclude: ['src/vendor/**', 'src/migrations/**', '**/*.d.ts'],
      reporter: ['text-summary', 'html'],
      // The measured coverage minus 2, so a change that drops tested code
      // fails CI. Raise them as coverage grows.
      thresholds: { statements: 89, branches: 84, functions: 90, lines: 91 },
    },
  },
});
