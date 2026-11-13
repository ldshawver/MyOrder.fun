import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /screen-privacy-real-capture\.spec\.ts/,
  timeout: 45_000,
  reporter: [["list"]],
  use: { baseURL: "http://127.0.0.1:4174", trace: "retain-on-failure" },
  webServer: {
    command: "PORT=4174 pnpm run dev",
    url: "http://127.0.0.1:4174/src/e2e/screenPrivacyCaptureProof.tsx",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{
    name: "desktop-chromium-real-display-track",
    use: {
      ...devices["Desktop Chrome"],
      launchOptions: {
        args: [
          "--use-fake-ui-for-media-stream",
          // Chromium supplies an actual MediaStream/MediaStreamTrack through
          // getDisplayMedia; the deterministic source avoids a CI picker.
          "--use-fake-device-for-media-stream",
          "--auto-select-desktop-capture-source=MyOrder Screen Privacy Proof",
        ],
      },
    },
  }],
});
