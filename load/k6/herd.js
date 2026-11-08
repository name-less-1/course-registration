/**
 * Thundering herd — K distinct students, one section (PLAN §7.2, §4.3).
 *
 * The claim that matters is not latency, it is the count: `created` must be exactly the
 * section's capacity, and the database must agree. The campaign reads both — k6's counters
 * and an independent `countDocuments` afterwards — because a self-reported winner count is
 * not evidence that the rows are right.
 *
 * Burst is the default (`per-vu-iterations`, one iteration per VU), because every student
 * firing at t=0 is what exposes read-check-write. `MODE=rate` exists to replay the same
 * section at a controlled arrival rate, where V0 has time to serialise and the bug hides.
 *
 * A raw 500-way connection burst is refused by this host before the API ever sees it, so the
 * burst shape warms one connection per VU on a stagger and then releases every claim at one
 * instant — see lib/burst.js. What is simultaneous is the claim, which is the thing under
 * test; the handshakes are not.
 *
 * Tokens are distinct per VU: with the unique (student, section) index, reusing a student
 * would turn the race into a duplicate-key test.
 */
import { distinctBearer, spreadBearer, population } from "./lib/session.js";
import { claim, counts } from "./lib/workload.js";
import { warmThenBarrier } from "./lib/burst.js";
import { summarise } from "./lib/report.js";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3001";
const SECTION_ID = __ENV.SECTION_ID;
const STUDENTS = Number(__ENV.STUDENTS || 500);
const RATE = Number(__ENV.RATE || 100);
const DURATION = __ENV.DURATION || "10s";
const RUN_ID = __ENV.RUN_ID || "adhoc";

if (!SECTION_ID) {
  throw new Error("SECTION_ID is required — the campaign creates a fixture section");
}
if (STUDENTS > population) {
  throw new Error(
    `STUDENTS=${STUDENTS} but only ${population} tokens — distinctness is the point of this profile`,
  );
}

export const options = {
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  scenarios:
    __ENV.MODE === "rate"
      ? {
          herd: {
            executor: "constant-arrival-rate",
            rate: RATE,
            timeUnit: "1s",
            duration: DURATION,
            preAllocatedVUs: Math.min(STUDENTS, 500),
            maxVUs: STUDENTS,
          },
        }
      : {
          herd: {
            executor: "per-vu-iterations",
            vus: STUDENTS,
            iterations: 1,
            maxDuration: "2m",
          },
        },
  thresholds: {
    // Not a gate: V1's retry storm legitimately reaches seconds on a hot section. A run
    // that takes longer than this is a failed harness, not a slow version.
    http_req_duration: ["p(99)<30000"],
  },
};

export default function () {
  const burst = __ENV.MODE !== "rate";
  if (burst) warmThenBarrier({ baseUrl: BASE_URL });
  claim({
    baseUrl: BASE_URL,
    sectionId: SECTION_ID,
    bearer: burst ? distinctBearer(__VU) : spreadBearer(__VU, __ITER),
    // No idempotency key: this is the pure race, and a key adds a lookup before it.
    tag: "herd",
  });
}

export function handleSummary(data) {
  return summarise(data, {
    profile: __ENV.MODE === "rate" ? "herd-rate" : "herd",
    version: __ENV.VERSION || "adhoc",
    section_id: SECTION_ID,
    capacity: Number(__ENV.CAPACITY || 0),
    students: STUDENTS,
    mode: __ENV.MODE || "burst",
    offered_rps_config: __ENV.MODE === "rate" ? RATE : null,
    population: Number(__ENV.POPULATION || population),
    created_helper: counts.created.name,
  });
}
