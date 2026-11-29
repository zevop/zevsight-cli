import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20_000,
    // The CLI tests spawn the built binary; build first (npm test runs it).
    globalSetup: ['tests/global-setup.ts'],
  },
});
