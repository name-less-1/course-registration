import { PASSWORD, expect, test } from "./fixtures";
import { signIn } from "./support/ui";

test.describe("session", () => {
  test("a wrong password is an error, not a session", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill("student@seatlock.test");
    await page.getByLabel("Password", { exact: true }).fill("not-the-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await expect(page.getByRole("alert").filter({ hasText: "Email or password is incorrect." })).toBeVisible();
    await expect(page).toHaveURL(/\/login/);

    const me = await page.request.get("/api/v1/auth/me");
    expect(me.status()).toBe(401);
  });

  test("signing out ends the session server-side", async ({ page, makeUser }) => {
    const user = await makeUser("bye");

    await signIn(page, user.email, PASSWORD);
    const before = await page.request.get("/api/v1/auth/me");
    expect(before.status()).toBe(200);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("link", { name: "Sign in", exact: true }).first()).toBeVisible();

    const after = await page.request.get("/api/v1/auth/me");
    expect(after.status()).toBe(401);

    // The server, not the client, decides that /schedule is not for a signed-out visitor.
    await page.goto("/schedule");
    await expect(page).toHaveURL(/\/login\?next=/);
  });

  test("the status page is an operator surface, not a student page", async ({
    page,
    makeUser,
  }) => {
    const student = await makeUser("nosy");
    await signIn(page, student.email, PASSWORD);

    // Not offered, and not reachable by typing the URL either.
    await expect(page.getByRole("link", { name: "Status", exact: true })).toHaveCount(0);
    await page.goto("/status");
    await expect(page.getByRole("heading", { name: "Status" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "There is no such page" })).toBeVisible();
  });

  test("signed out, the status page asks who you are first", async ({ page }) => {
    await page.goto("/status");
    await expect(page).toHaveURL(/\/login\?next=%2Fstatus|\/login\?next=\/status/);
  });

  test("the status page reports the running strategy", async ({ page }) => {
    await signIn(page, "admin@seatlock.test", "seatlock123");
    await page.goto("/status");
    await expect(page.getByRole("heading", { name: "Status" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "V1b", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "This process" })).toBeVisible();
    await expect(page.getByRole("link", { name: "/api/v1/metrics" })).toBeVisible();
  });

  // The other half of the gate: the student test above proves the surface is hidden and
  // 404s, this one proves it is actually reachable by the role that owns it — a gate that
  // refuses everyone would pass the first test and fail the product.
  test("an admin is offered the status page and can open it", async ({ page }) => {
    await signIn(page, "admin@seatlock.test", "seatlock123");

    const link = page.getByRole("link", { name: "Status", exact: true });
    await expect(link).toBeVisible();
    await link.click();

    await expect(page).toHaveURL(/\/status$/);
    await expect(page.getByRole("heading", { name: "Status" })).toBeVisible();
  });
});
