import { PASSWORD, expect, test } from "./fixtures";
import { findRow, signIn, signUp } from "./support/ui";

test.describe("claiming a seat", () => {
  test("a claim becomes a block on the week", async ({ page, makeSection, makeEmail }) => {
    const section = await makeSection({ capacity: 5, label: "claim" });
    const email = makeEmail("claimant");

    await signUp(page, email, PASSWORD);
    await expect(page.getByText(email.split("@")[0], { exact: true })).toBeVisible();

    const row = await findRow(page, section.code);
    await row.getByRole("button", { name: /^Claim/ }).click();
    await expect(row.getByText("Registered")).toBeVisible();

    // The UI said yes; the server must agree.
    const mine = await page.request.get("/api/v1/registrations/mine");
    expect(mine.status()).toBe(200);
    expect(await mine.json()).toHaveLength(1);

    await page.getByRole("link", { name: "My week", exact: true }).click();
    await expect(page.getByRole("heading", { name: "My week" })).toBeVisible();
    await expect(page.locator(`[title^="${section.code}"]`)).toBeVisible();
  });

  test("a claim that loses the race is refused, not swallowed", async ({
    page,
    makeSection,
    makeUser,
    claimAs,
  }) => {
    const section = await makeSection({ capacity: 1, label: "race" });
    const late = await makeUser("late");
    const filler = await makeUser("filler");

    await signIn(page, late.email, PASSWORD);
    const row = await findRow(page, section.code);
    await expect(row.getByRole("button", { name: /^Claim/ })).toBeVisible();

    // Freeze the stale view: the poll would otherwise correct the seat count before the
    // click and the test would never reach the server-side decision. This is exactly the
    // situation a real student is in between two polls.
    await page.route("**/api/v1/sections?*", (route) => route.abort());

    const filled = await claimAs(filler, section.sectionId);
    expect(filled.status()).toBe(201);

    await row.getByRole("button", { name: /^Claim/ }).click();
    await expect(row.getByText("Full", { exact: true })).toBeVisible();

    const mine = await page.request.get("/api/v1/registrations/mine");
    expect(await mine.json()).toHaveLength(0);
  });

  test("the section page claims and then says so", async ({ page, makeSection, makeUser }) => {
    const section = await makeSection({ capacity: 3, label: "detail" });
    const user = await makeUser("detail");

    await signIn(page, user.email, PASSWORD);
    await findRow(page, section.code);
    await page.getByRole("link", { name: new RegExp(`^${section.code}`) }).first().click();

    await expect(page).toHaveURL(new RegExp(`/sections/[a-f0-9]{24}`));
    await expect(page.getByRole("heading", { name: "Meetings" })).toBeVisible();

    await page.getByRole("button", { name: /^Claim a seat/ }).click();
    await expect(page.getByRole("link", { name: /See it on your timetable/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Claim a seat/ })).toHaveCount(0);
  });
});
