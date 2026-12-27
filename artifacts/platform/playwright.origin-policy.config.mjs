import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e", testMatch: "browser-origin-policy.spec.mjs",
  use: { browserName: "chromium", headless: true }, workers: 1,
  reporter: "list", outputDir: "/tmp/myorder-origin-policy-playwright",
});
