import { availableParallelism } from 'node:os';
import { defineConfig } from '@playwright/test';

// Each scenario starts its own Outpost instance on an OS-assigned port with a
// fresh data directory, so files can run side by side. Each worker runs both
// Chromium and an `outpost serve` process, so default to half the logical CPUs
// (clamped to 1–8) to avoid oversubscribing small CI runners. PLAYWRIGHT_WORKERS
// overrides how many run at once.
const defaultWorkers = Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));
const workers = Number(process.env.PLAYWRIGHT_WORKERS || defaultWorkers);
if (!Number.isInteger(workers) || workers < 1) {
  throw new Error('PLAYWRIGHT_WORKERS must be a positive whole number, got ' + JSON.stringify(process.env.PLAYWRIGHT_WORKERS));
}

// CI runs on small shared machines, where a page or a mail sync that takes a
// moment here can take several seconds. Waits get longer there, so a slow
// runner is not read as a failure.
const wait = process.env.CI ? 15_000 : 8_000;

export default defineConfig({
  globalSetup: './e2e/global-setup.ts',
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers,
  timeout: process.env.CI ? 120_000 : 45_000,
  expect: { timeout: wait },
  reporter: 'line',
  use: {
    browserName: 'chromium',
    colorScheme: 'light',
    ignoreHTTPSErrors: true,
    actionTimeout: wait,
    serviceWorkers: 'block',
    trace: process.env.PW_TRACE ? 'retain-on-failure' : (process.env.CI ? 'on-first-retry' : 'off'),
  },
});
