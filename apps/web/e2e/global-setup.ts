import { sweepStaleFixtures, withMongo } from "./support/mongo";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";

/**
 * The suite runs against a live stack. Playwright can start the web server (see
 * playwright.config.ts) but not the API, so failing here is clearer than a wall of
 * timeouts: no API, no claim.
 */
export default async function globalSetup() {
  try {
    const response = await fetch(`${BASE_URL}/api/v1/health`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const health = (await response.json()) as { status?: string };
    if (health.status !== "ok") {
      throw new Error(`API is degraded: ${JSON.stringify(health)}`);
    }
  } catch (error) {
    throw new Error(
      `The API is not reachable through ${BASE_URL}/api/v1/health â€” start it first ` +
        `(apps/api: SEAT_STRATEGY=v2 SEAT_FAIL_MODE=open node dist/main.js). ${String(error)}`,
    );
  }

  await withMongo(sweepStaleFixtures);
}
