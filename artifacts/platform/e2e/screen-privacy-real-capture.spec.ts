import { expect, test } from "@playwright/test";

test("an actual getDisplayMedia track locks content until the ended track is checked", async ({ page }) => {
  await page.goto("/screen-privacy-proof.html");
  await page.getByRole("button", { name: "Start MyOrder capture" }).click();

  const overlay = page.getByTestId("screen-privacy-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Screen Privacy Protection");
  await expect(page.getByTestId("screen-privacy-content")).toHaveAttribute("aria-hidden", "true");

  await page.getByRole("button", { name: "Check Again" }).click();
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("still active");

  await page.evaluate(() => window.__myOrderPrivacyProofStream?.getVideoTracks().forEach(track => track.stop()));
  await expect(overlay).toBeVisible();
  await page.getByRole("button", { name: "Check Again" }).click();
  await expect(overlay).toBeHidden();
  await expect(page.getByTestId("proof-sensitive-content")).toBeVisible();
});
