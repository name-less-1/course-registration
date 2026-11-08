/**
 * Who is claiming.
 *
 * The first version of these scripts logged in every student over HTTP in `setup()`. With
 * 10 000 seeded students that is 10 000 bcrypt comparisons before a single claim, which is
 * minutes of setup and nothing to do with the race being measured. The campaign mints one
 * access token per seeded student instead, and passes the file in `TOKENS_FILE`.
 *
 * This does not weaken the test: the token is the same JWT the login endpoint issues, signed
 * with the same secret, and the API verifies it on every request. What it removes is bcrypt,
 * which is a login-rate measurement, not a registration-rate one.
 */
import { SharedArray } from "k6/data";

const path = __ENV.TOKENS_FILE;
if (!path) {
  throw new Error(
    "TOKENS_FILE is required — run the campaign, or mint tokens with `pnpm --filter @seatlock/api campaign:tokens`",
  );
}

// SharedArray, not a plain array: init data is copied once per VU, and 10 000 tokens per VU
// would cost gigabytes for no reason.
const tokens = new SharedArray("tokens", () => JSON.parse(open(path)));

if (tokens.length === 0) {
  throw new Error(`TOKENS_FILE ${path} is empty`);
}

export const population = tokens.length;

/**
 * One distinct student per VU. Correct only for bounded executors (the herd runs one
 * iteration per VU), which is exactly where distinctness is load-bearing: the unique
 * (student, section) index would otherwise turn the race into a duplicate-key test.
 */
export function distinctBearer(vu) {
  return `Bearer ${tokens[(vu - 1) % tokens.length]}`;
}

/**
 * Spread across the population for executors that reuse VUs. Not a guarantee of
 * distinctness — with more requests than students there cannot be one — but the stride
 * makes reuse rare and uncorrelated with the section choice.
 */
export function spreadBearer(vu, iter) {
  return `Bearer ${tokens[(vu * 7919 + iter * 104729) % tokens.length]}`;
}
