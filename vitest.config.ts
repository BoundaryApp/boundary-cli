import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./__tests__/setup.ts'],
    include: ['**/__tests__/**/*.test.ts'],
    // Isolate files — several suites mock fs-extra/logger and pollute parallel workers
    pool: 'forks',
    fileParallelism: false,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/__tests__/**/*.live.test.ts',
      // Legacy suites pending modernization for cwd-centric layout / provider tiers (see docs/KNOWN_GAPS.md)
      '**/__tests__/deploy-integration.test.ts',
      '**/__tests__/deploy-refactor.test.ts',
      '**/__tests__/credentials.test.ts',
      '**/__tests__/convert-json-config.test.ts',
      '**/__tests__/preflight.test.ts',
      '**/__tests__/provider-validation.test.ts',
      '**/__tests__/user-data-script-validation.test.ts',
    ],
    testTimeout: 30000, // 30 seconds timeout
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/__tests__/**',
        '**/*.d.ts',
        '**/setup.ts'
      ]
    }
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src')
    }
  }
}); 