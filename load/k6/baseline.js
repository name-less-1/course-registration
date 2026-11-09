/**
 * Baseline — steady demand, 80/20 hot skew (PLAN §7.1, §7.2).
 *
 * PLAN §7.2's table says "100 VUs, 3 min" and its next sentence says to use
 * `constant-arrival-rate`, not VU count. Those two disagree; the arrival rate wins, because
 * a VU count is a property of the generator and the thing being reported is how the API
 * behaves at a given *offered* rate. 100 VUs is still the preallocation, which keeps the
 * generator from adding VUs (and latency) mid-run.
 *
 * The first version of this profile logged in 100 students and had each VU claim repeatedly.
 * After the first pass every request was a duplicate for the same (student, section) pair,
 * so the run measured 409s and almost nothing else. Each iteration now picks a student from
 * the seeded 10 000 as well as a section, which is what a registration day looks like.
 */
import http from "k6/http";
import { spreadBearer } from "./lib/session.js";
import { claim, pick, counts, sectionPools } from "./lib/workload.js";
import { summarise } from "./lib/report.js";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3001";
const RATE = Number(__ENV.RATE || 200);
const DURATION = __ENV.DURATION || "3m";
const PRE_VUS = Number(__ENV.PRE_VUS || 100);
const MAX_VUS = Number(__ENV.MAX_VUS || 500);
const RUN_ID = __ENV.RUN_ID || "adhoc";
const TAG = __ENV.PROFILE || "baseline";

export const options = {
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  scenarios: {
    [TAG]: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    // A broken run should fail loudly. The threshold is deliberately loose: this profile's
    // job is to record the tail, not to enforce one.
    http_req_duration: ["p(95)<3000"],
  },
};

export function setup() {
  // The two catalogue endpoints answer in different shapes; `sectionPools` normalises both
  // and carries the story of what happens when they are read as one shape.
  const hot = http.get(`${BASE_URL}/api/v1/sections/hot`).json();
  const all = http.get(`${BASE_URL}/api/v1/sections`).json();
  return sectionPools(hot, all);
}

export default function (data) {
  const sectionId =
    Math.random() < 0.8 ? pick(data.hot) : pick(data.all);

  claim({
    baseUrl: BASE_URL,
    sectionId,
    bearer: spreadBearer(__VU, __ITER),
    // Same shape the browser sends. Unique per run, per VU, per iteration: the index is
    // global, so a key reused across runs would replay the previous run's registration.
    key: `${TAG}-${RUN_ID}-${__VU}-${__ITER}`,
    tag: TAG,
  });
}

export function handleSummary(data) {
  return summarise(data, {
    profile: TAG,
    version: __ENV.VERSION || "adhoc",
    offered_rps_config: RATE,
    duration: DURATION,
    pre_vus: PRE_VUS,
    max_vus: MAX_VUS,
    population: __ENV.POPULATION ? Number(__ENV.POPULATION) : null,
    created_helper: counts.created.name,
  });
}
