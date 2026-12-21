import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  snapshotPathTemplate: "{testDir}/{testFileName}-snapshots/{arg}-{projectName}{ext}",
  timeout: 30_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.01,
      scale: "device",
    },
  },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    headless: true,
    deviceScaleFactor: 2,
    launchOptions: {
      args: ["--test-type="],
    },
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        headless: true,
        deviceScaleFactor: 2,
        launchOptions: {
          args: ["--test-type="],
        },
      },
    },
  ],
  webServer: {
    command: "pnpm exec vite --port 4173 --host 127.0.0.1 --strictPort",
    url: "http://127.0.0.1:4173/tests/e2e/harness.html",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
