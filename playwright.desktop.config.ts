import { defineConfig } from '@playwright/test';

/**
 * Tests of the desktop app: Playwright starts the built Electron app itself (with the offline
 * mock providers), so there is no web server to configure. One worker, because every test
 * opens a real window and the program-capture test plays real sound.
 */
export default defineConfig({
  testDir: 'tests/desktop',
  timeout: 90_000,
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
});
