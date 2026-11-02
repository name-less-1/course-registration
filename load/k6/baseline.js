/**
 * Baseline profile — 100 VUs for 3 minutes (README §7.2), 80/20 hot skew (§7.1).
 * This is the V0 latency floor and the comparison base for V1/V2.
 */
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3001";
const VUS = Number(__ENV.VUS || 100);
const DURATION = __ENV.DURATION || "3m";
const PASSWORD = __ENV.PASSWORD || "password123";

export const options = {
  // k6 only computes the percentiles that are declared; p(99) is the headline metric
  // (README §7.3), so ask for it explicitly or it is silently absent from the summary.
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  scenarios: {
    baseline: {
      executor: "constant-vus",
      vus: VUS,
      duration: DURATION,
    },
  },
  thresholds: {
    http_req_duration: ["p(95)<2000"],
  },
};

const created = new Counter("register_created");
const conflict = new Counter("register_conflict");
const other = new Counter("register_other");

function login(email) {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email, password: PASSWORD }),
    { headers: { "Content-Type": "application/json" } },
  );
  const cookie = res.cookies.access_token?.[0]?.value;
  if (!cookie) throw new Error(`login failed for ${email}: ${res.status}`);
  return cookie;
}

export function setup() {
  const hot = http.get(`${BASE_URL}/api/v1/sections/hot`).json();
  const all = http.get(`${BASE_URL}/api/v1/sections`).json();
  const tokens = [];
  for (let i = 0; i < VUS; i++) {
    tokens.push(login(`student${i}@seatlock.test`));
  }
  return { hot, all: all.map((s) => s.id), tokens };
}

export default function (data) {
  const token = data.tokens[(__VU - 1) % data.tokens.length];
  const sectionId =
    Math.random() < 0.8
      ? data.hot[Math.floor(Math.random() * data.hot.length)]
      : data.all[Math.floor(Math.random() * data.all.length)];

  const res = http.post(
    `${BASE_URL}/api/v1/registrations`,
    JSON.stringify({ sectionId }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    },
  );

  if (res.status === 201) created.add(1);
  else if (res.status === 409) conflict.add(1);
  else other.add(1);

  check(res, { "expected status": (r) => r.status === 201 || r.status === 409 });
}

export function handleSummary(data) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const v = data.metrics.http_req_duration?.values ?? {};
  const summary = {
    vus: VUS,
    duration: DURATION,
    created: data.metrics.register_created?.values?.count ?? 0,
    conflict: data.metrics.register_conflict?.values?.count ?? 0,
    other: data.metrics.register_other?.values?.count ?? 0,
    iterations: data.metrics.iterations?.values?.count ?? 0,
    throughput_rps:
      data.metrics.iterations?.values?.rate?.toFixed(1) ?? null,
    p50_ms: v.med,
    p95_ms: v["p(95)"],
    p99_ms: v["p(99)"],
  };
  return {
    [`load/results/baseline-vus${VUS}-${stamp}.json`]: JSON.stringify(summary, null, 2),
    stdout: `\nbaseline complete: ${JSON.stringify(summary)}\n`,
  };
}
