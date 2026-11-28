import { defineConfig, devices } from '@playwright/test';

// Use a locally installed Chromium if PW_CHROMIUM or CHROME_PATH is set; otherwise Playwright's own.
const executablePath = process.env.PW_CHROMIUM || process.env.CHROME_PATH || undefined;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'list' : 'line',
  use: {
    baseURL: 'http://localhost:8787',
    trace: 'retain-on-failure',
    launchOptions: { executablePath },
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], launchOptions: { executablePath } } },
    {
      name: 'phone-320',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 320, height: 720 },
        launchOptions: { executablePath },
      },
    },
  ],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:8787/v1/health',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
