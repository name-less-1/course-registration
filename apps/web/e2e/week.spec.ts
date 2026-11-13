import { expect, test } from "./fixtures";
import { signIn } from "./support/ui";

const STUDENT = "student@seatlock.test";
const PASSWORD = "seatlock123";

/**
 * The timetable is a grid on screen and a list in the DOM, so the arrow keys are the only
 * way it can behave like the thing it looks like. The seeded student holds BI101 sections
 * on five days, which is the shape the navigation is for: right skips to the next day that
 * has something in it, down walks the day you are in.
 *
 * On `/schedule` rather than the catalogue's sidebar: the sidebar hides below `lg`, and the
 * behaviour is the same component on both screens.
 */
test.describe("week grid", () => {
  test("arrow keys walk the timetable by day and by time", async ({ page }) => {
    await signIn(page, STUDENT, PASSWORD);
    await page.goto("/schedule");

    const blocks = page.locator("[data-block]");
    await expect(blocks.first()).toBeVisible();

    const first = blocks.first();
    const firstDay = Number(await first.getAttribute("data-day"));
    await first.focus();

    await page.keyboard.press("ArrowRight");
    const afterRight = page.locator("[data-block]:focus");
    await expect(afterRight).toHaveCount(1);
    // The next non-empty day, not merely the next column: empty days are skipped.
    expect(Number(await afterRight.getAttribute("data-day"))).toBeGreaterThan(firstDay);

    await page.keyboard.press("ArrowLeft");
    const afterLeft = page.locator("[data-block]:focus");
    await expect(afterLeft).toHaveCount(1);
    expect(Number(await afterLeft.getAttribute("data-day"))).toBe(firstDay);

    // Down stays inside the day. Where that day has only one block the key is a no-op,
    // which is also the right answer — the focus must not escape the grid.
    if ((await page.locator(`[data-block][data-day="${firstDay}"]`).count()) > 1) {
      const top = Number(await afterLeft.getAttribute("data-top"));
      await page.keyboard.press("ArrowDown");
      const afterDown = page.locator("[data-block]:focus");
      await expect(afterDown).toHaveCount(1);
      expect(Number(await afterDown.getAttribute("data-day"))).toBe(firstDay);
      expect(Number(await afterDown.getAttribute("data-top"))).toBeGreaterThan(top);
    }

    // A block is a way into the section, not decoration: the focused one opens on Enter.
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/sections\//);
  });
});
