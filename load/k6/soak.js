/**
 * Soak — steady load for ten minutes (PLAN §7.2: "leaks, drift, memory").
 *
 * The interesting signals are not in this file. k6 reports whether the API *answered*
 * for ten minutes; the campaign samples the API's RSS, the reconciler's drift and the
 * stores' counters while it runs. A leak shows up as memory that does not come back, a
 * compensation that lost a seat shows up as `reconcile_drift` and a repair count, and a
 * counter that drifts away from the rows shows up in the independent count afterwards.
 */
import http from "k6/http";
import { spreadBearer } from "./lib/session.js";
import { claim, pick } from "./lib/workload.js";
import { summarise } from "./lib/report.js";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3001";
const RATE = Number(__ENV.RATE || 400);
const DURATION = __ENV.DURATION || "10m";
const PRE_VUS = Number(__ENV.PRE_VUS || 200);
const MAX_VUS = Number(__ENV.MAX_VUS || 800);
const RUN_ID = __ENV.RUN_ID || "adhoc";

export const options = {
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  scenarios: {
    soak: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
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
    key: `soak-${RUN_ID}-${__VU}-${__ITER}`,
    tag: "soak",
  });
}

export function handleSummary(data) {
  return summarise(data, {
    profile: "soak",
    version: __ENV.VERSION || "adhoc",
    offered_rps_config: RATE,
    duration: DURATION,
    pre_vus: PRE_VUS,
    max_vus: MAX_VUS,
  });
}
