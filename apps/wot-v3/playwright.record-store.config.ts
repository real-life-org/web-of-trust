import { defineConfig } from '@playwright/test'

// The browser run of the record store over IndexedDB (e2e/record-store-idb): the library's contract
// suite and a smoke in real Chromium. No web server: the spec bundles its page and serves it on a routed
// localhost origin. A local Chromium via WOT_CHROME_PATH instead of `playwright install`.
const executablePath = process.env.WOT_CHROME_PATH

export default defineConfig({
  testDir: 'e2e/record-store-idb',
  testMatch: ['*.browser.ts'],
  retries: 0,
  workers: 1,
  timeout: 600_000,
  reporter: [['list']],
  use: { ...(executablePath ? { launchOptions: { executablePath } } : {}) },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
})
