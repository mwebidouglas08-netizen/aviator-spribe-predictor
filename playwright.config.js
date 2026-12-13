import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./browser-tests",

  timeout: 60000,

  fullyParallel: false,

  reporter: "list",

  use: {
    baseURL: "http://127.0.0.1:3000",
    browserName: "chromium",
    headless: true
  },

  webServer: {
    command: "npm start",
    url: "http://127.0.0.1:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 30000
  }
});
