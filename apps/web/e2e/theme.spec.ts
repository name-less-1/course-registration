import { expect, test } from "./fixtures";

/**
 * Light mode is a second design, not an inverted one, so the thing worth testing is that
 * the choice survives the places a student actually goes: a reload, a client-side
 * navigation, and a fresh page in the same tab.
 */
test.describe("theme", () => {
  test("a chosen theme survives reloads and navigation", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", /^(dark|light)$/);

    const toLight = page.getByRole("button", { name: "Switch to light theme" });
    await toLight.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // The inline script applies the stored theme before paint on any route, not only "/".
    await page.goto("/login");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // The button describes where it will take you, so in light it offers dark.
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });
});
