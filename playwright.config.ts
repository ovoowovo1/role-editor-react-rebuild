import fs from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// Some managed Windows environments prevent Playwright's downloaded
// headless-shell from being spawned (`spawn EPERM`).  Prefer the installed
// Chrome binary there; CI on Linux continues to use the browser installed by
// `playwright install --with-deps chromium`.
const systemChromePath =
  process.platform === 'win32'
    ? [
        `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
        `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
        `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`
      ].find(candidate => candidate && fs.existsSync(candidate))
    : process.env.PLAYWRIGHT_USE_SYSTEM_CHROME === '1'
      ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find(candidate =>
          fs.existsSync(candidate)
        )
      : undefined;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  testIgnore: process.env.SKIP_BLACK_WHITE_FILL_TESTS === '1' ? ['**/blackFill*.e2e.ts', '**/editorBlackAreaFill.e2e.ts'] : [],
  outputDir: './test-results/playwright',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['html', { open: 'never' }], ['github'], ['list']] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:5174',
    trace: process.env.CI ? 'on-first-retry' : 'off',
    screenshot: 'only-on-failure',
    // Avoid Playwright's bundled ffmpeg when running against system Chrome
    // (managed Windows blocks ffmpeg spawn; Linux CI skips ms-playwright downloads).
    video: process.env.CI && !systemChromePath ? 'on-first-retry' : 'off'
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(systemChromePath ? { launchOptions: { executablePath: systemChromePath } } : {})
      }
    }
  ],
  globalSetup: './e2e/globalSetup.ts'
});
