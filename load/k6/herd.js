/**
 * Exactly-one-winner / fill profile (README §4.3, §7.2).
 *
 * K distinct students race for SECTION_ID. Different logins are mandatory: the unique
 * index on (studentId, sectionId) would otherwise mask the race.
 *
 *   SECTION_ID=<id> STUDENTS=500 k6 run load/k6/herd.js         # 1 seat → expect 1x201
 *   SECTION_ID=<id> STUDENTS=1000 k6 run load/k6/herd.js        # 200 seats → expect 200x201
 *
 * Results are printed by handleSummary and written to load/results/herd-<ts>.json.
 */
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3001";
const SECTION_ID = __ENV.SECTION_ID;
const STUDENTS = Number(__ENV.STUDENTS || 500);
const RATE = Number(__ENV.RATE || 100); // attempts per second
const DURATION = __ENV.DURATION || "10s";
const PASSWORD = __ENV.PASSWORD || "password123";

if (!SECTION_ID) {
  throw new Error("SECTION_ID is required — take it from `pnpm seed` output");
}

export const options = {
  // k6 only computes declared percentiles; p(99) is the headline metric (README §7.3).
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  // Logging in STUDENTS accounts one-by-one dominates setup time.
  setupTimeout: "5m",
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
          // Burst: every student fires at t=0. This is what actually exposes
          // read-check-write races — a steady rate gives V0 time to serialise.
          herd: {
            executor: "per-vu-iterations",
            vus: STUDENTS,
            iterations: 1,
            maxDuration: "2m",
          },
        },
  thresholds: {
    http_req_duration: ["p(99)<3000"],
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
  if (!cookie) {
    throw new Error(`login failed for ${email}: ${res.status} ${res.body}`);
  }
  return cookie;
}

export function setup() {
  const tokens = [];
  for (let i = 0; i < STUDENTS; i++) {
    tokens.push(login(`student${i}@seatlock.test`));
  }
  return { tokens };
}

export default function (data) {
  const token = data.tokens[(__VU - 1) % data.tokens.length];
  const res = http.post(
    `${BASE_URL}/api/v1/registrations`,
    JSON.stringify({ sectionId: SECTION_ID }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      tags: { scenario: "herd" },
    },
  );

  if (res.status === 201) created.add(1);
  else if (res.status === 409) conflict.add(1);
  else other.add(1);

  check(res, { "expected status": (r) => r.status === 201 || r.status === 409 });
}

export function handleSummary(data) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const c = data.metrics.register_created?.values?.count ?? 0;
  const k = data.metrics.register_conflict?.values?.count ?? 0;
  const o = data.metrics.register_other?.values?.count ?? 0;
  const v = data.metrics.http_req_duration?.values ?? {};
  const summary = {
    sectionId: SECTION_ID,
    students: STUDENTS,
    created: c,
    conflict: k,
    other: o,
    p50_ms: v.med,
    p95_ms: v["p(95)"],
    p99_ms: v["p(99)"],
  };
  return {
    [`load/results/herd-${stamp}.json`]: JSON.stringify(summary, null, 2),
    stdout: `\ncreated=${c} conflict=${k} other=${o} p50=${v.med} p99=${v["p(99)"]}\n`,
  };
}
