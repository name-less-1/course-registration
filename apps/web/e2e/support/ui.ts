import { Page } from "@playwright/test";
import { expect } from "../fixtures";

/** The form is the only way in, so the tests use it rather than forging a cookie. */
export async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

export async function signUp(page: Page, email: string, password: string) {
  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

/**
 * The catalogue row for a code. Searching first matters: the catalogue holds 200+
 * sections and the fixture is not near the top of any sort order.
 */
export async function findRow(page: Page, code: string) {
  await page.getByLabel("Search sections").fill(code);
  const row = page.locator("li").filter({ hasText: code }).first();
  await expect(row).toBeVisible();
  return row;
}
