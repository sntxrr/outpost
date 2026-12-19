import { defineConfig } from '@playwright/test';

// Dedicated Playwright configuration for scripted README and wiki screenshot
// capture (`make docs-screenshots`). Kept separate from `playwright.config.ts`
// so `npm --prefix web run test:e2e`, CI, and `scripts/check-new-tests` never
// run it.
export default defineConfig({
  testDir: './e2e/docs',
  testMatch: 'screenshots.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    timezoneId: process.env.OUTPOST_DOCS_TZ || 'America/Los_Angeles',
    colorScheme: 'light',
    ignoreHTTPSErrors: true,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    actionTimeout: 15_000,
    trace: 'off',
  },
});
