/**
 * Making a 500-way simultaneous burst actually deliverable on this host.
 *
 * A herd is only evidence if all the claims arrive together — that is the whole point of
 * `per-vu-iterations`. But on Windows this box refuses a *connection* burst long before it
 * refuses a *request* burst:
 *
 *     500 VUs dialing at t=0      → 296 answers, 204 refused (ECONNREFUSED)
 *     500 VUs dialing 1 ms apart  → 500 answers, 0 refused
 *
 * Measured both ways with a trivial `GET /health`, and against a bare Node server with
 * `listen(..., 4096)` as a control, so this is the host's SYN/accept burst limit, not
 * SeatLock and not the listen backlog. Without a fix the herd would measure Windows and
 * report it as 204 "other" responses.
 *
 * So: open each VU's connection on a small stagger (cheap, uncontended, ≤1 s total), then
 * hold every VU until one common wall-clock instant and fire all the claims over sockets
 * that already exist. The claims are still simultaneous — `fire_spread_ms` in the summary
 * is the measured width of that window, so the report can be checked rather than trusted.
 *
 * Node's default `keepAliveTimeout` is 5 s and the longest warm-to-fire gap here is the
 * barrier, so a socket is never idle long enough for the server to close it.
 */
import http from "k6/http";
import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

/** When each claim actually left its VU. The spread of this is the herd's honesty check. */
export const fireAt = new Trend("herd_fire_at_ms");
export const warmups = new Counter("herd_warmup");

export function warmThenBarrier({ baseUrl }) {
  const startedAt = Date.now();
  const staggerMs = Number(__ENV.WARM_STAGGER_MS || 2);
  const barrierMs = Number(__ENV.BARRIER_MS || 1500);

  // VU numbers are 1-based, so VU 1 dials immediately and VU n at (n-1)*stagger.
  const dialAt = (__VU - 1) * staggerMs;
  if (dialAt > 0) sleep(dialAt / 1000);

  warmups.add(1);
  http.get(`${baseUrl}/api/v1/health`, { tags: { phase: "warm" } });

  // Line every VU up on the same instant, compensating for the stagger it already slept.
  const untilBarrier = barrierMs - (Date.now() - startedAt);
  if (untilBarrier > 0) sleep(untilBarrier / 1000);

  fireAt.add(Date.now());
}
