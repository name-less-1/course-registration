/**
 * Ramp — the throughput curve (PLAN §7.2).
 *
 *   start 100/s → 500/s → 1 000/s → 2 000/s, one minute per stage
 *
 * An arrival-rate ramp, not a VU ramp, for the same reason as the baseline: a VU ramp
 * measures how many virtual users this laptop can hold asleep, and hides the point where
 * the API stops keeping up. `dropped_iterations` is reported, so a run that ran out of
 * generator shows it rather than reporting the generator's ceiling as the API's throughput.
 *
 * The schedule is `STAGES` JSON so the campaign can run a ten-second version of the same
 * code path before spending three minutes on the real one.
 */
import http from "k6/http";
import { spreadBearer } from "./lib/session.js";
import { claim, pick } from "./lib/workload.js";
import { summarise } from "./lib/report.js";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3001";
const START_RATE = Number(__ENV.START_RATE || 100);
const PRE_VUS = Number(__ENV.PRE_VUS || 200);
const MAX_VUS = Number(__ENV.MAX_VUS || 4000);
const RUN_ID = __ENV.RUN_ID || "adhoc";

const DEFAULT_STAGES = [
  { target: 100, duration: "10s" },
  { target: 500, duration: "60s" },
  { target: 1000, duration: "60s" },
  { target: 2000, duration: "60s" },
];

const stages = __ENV.STAGES ? JSON.parse(__ENV.STAGES) : DEFAULT_STAGES;

export const options = {
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  scenarios: {
    ramp: {
      executor: "ramping-arrival-rate",
      startRate: START_RATE,
      timeUnit: "1s",
      stages,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
      // A stage boundary must not discard requests already in flight; let them finish and
      // count them, or the tail of the highest stage is under-reported.
      gracefulStop: "30s",
    },
  },
};

export function setup() {
  const hot = http.get(`${BASE_URL}/api/v1/sections/hot`).json();
  const all = http.get(`${BASE_URL}/api/v1/sections`).json();
  return { hot: hot.map((s) => s.id), all: all.map((s) => s.id) };
}

export default function (data) {
  const sectionId = Math.random() < 0.8 ? pick(data.hot) : pick(data.all);
  claim({
    baseUrl: BASE_URL,
    sectionId,
    bearer: spreadBearer(__VU, __ITER),
    key: `ramp-${RUN_ID}-${__VU}-${__ITER}`,
    tag: "ramp",
  });
}

export function handleSummary(data) {
  return summarise(data, {
    profile: "ramp",
    version: __ENV.VERSION || "adhoc",
    stages,
    start_rate: START_RATE,
    pre_vus: PRE_VUS,
    max_vus: MAX_VUS,
  });
}
