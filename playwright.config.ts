import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * Browser smoke suite: real Chromium against the real API (demo mode,
 * fixture rail, throwaway data dir) and the real Vite dev server proxying
 * /api to it. No mocks — this is the layer package tests cannot cover.
 *
 * Run: npm run test:e2e   (first time: npx playwright install chromium)
 */

const API_PORT = 3101;
const WEB_PORT = 5174;
const WEB_XVERSE_OFF_PORT = 5175;
const dataDir = mkdtempSync(join(tmpdir(), "satsloom-e2e-"));

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: "retain-on-failure",
    // Local escape hatch when the Playwright-managed browser is unavailable.
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
      : undefined,
  },
  projects: [
    {
      name: "chromium",
      testIgnore: /xverse-off\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium-xverse-off",
      testMatch: /xverse-off\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${WEB_XVERSE_OFF_PORT}` },
    },
  ],
  webServer: [
    {
      command: "npm run bundle --workspace @satsloom/api && node apps/api/dist/server.mjs",
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: {
        PORT: String(API_PORT),
        SATSLOOM_DEMO_MODE: "true",
        SATSLOOM_ADMIN_TOKEN: "e2e-operator-token",
        SATSLOOM_DATA_DIR: dataDir,
        SATSLOOM_DATA_FILE: join(dataDir, "satsloom.json"),
      },
    },
    {
      command: `npm run dev --workspace @satsloom/web -- --port ${WEB_PORT} --strictPort --bypass-lock`,
      url: `http://127.0.0.1:${WEB_PORT}/`,
      timeout: 120_000,
      reuseExistingServer: false,
      // Keep the dormant Xverse path covered while it is off in production.
      env: { VITE_API_PORT: String(API_PORT), VITE_XVERSE_CHECKOUT: "true" },
    },
    {
      command: `npm run dev --workspace @satsloom/web -- --port ${WEB_XVERSE_OFF_PORT} --strictPort --bypass-lock`,
      url: `http://127.0.0.1:${WEB_XVERSE_OFF_PORT}/`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: { VITE_API_PORT: String(API_PORT) },
    },
  ],
});
