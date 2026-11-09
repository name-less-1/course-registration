/**
 * One claim, counted the way PLAN §7.3 asks: by outcome, not lumped into "failed".
 *
 *   201 → created    409 → conflict    503 → shed     everything else → other
 *
 * `shed` is separate from `other` because V2b answering 503 is a decision, not a fault: it
 * means the gate was unavailable and the API chose to refuse rather than guess. A 500 is
 * `other`, and it is the only bucket that counts as a bug.
 *
 * Unexpected statuses are also broken out individually. "other=157" is a symptom; "500" is
 * a diagnosis, and during the campaign that difference is the difference between a run that
 * can be explained and a run that has to be thrown away.
 */
import http from "k6/http";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";

export const counts = {
  created: new Counter("register_created"),
  conflict: new Counter("register_conflict"),
  shed: new Counter("register_shed"),
  other: new Counter("register_other"),
};

/**
 * Claim latency on its own metric. `http_req_duration` also holds the herd's connection
 * warm-ups (a `/health` round trip that is not a registration), and averaging a 2 ms health
 * check into the claim tail is a small lie that costs nothing to avoid.
 */
export const claimMs = new Trend("claim_ms");

/** Statuses that are not part of the contract, counted separately. */
const byStatus = {
  400: new Counter("register_400"),
  401: new Counter("register_401"),
  403: new Counter("register_403"),
  404: new Counter("register_404"),
  429: new Counter("register_429"),
  500: new Counter("register_500"),
};
const network = new Counter("register_network");

/** One unexpected response per VU is enough to see it without flooding a 500-VU run. */
let reported = false;

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * The catalogue answers in two shapes: `/sections` returns sections with an `id` field and
 * `/sections/hot` returns bare id strings. Reading the hot list as objects gives
 * `undefined` for every entry, which serialises to a body with no `sectionId` at all — a
 * 400 on every request that used it.
 *
 * That is not a hypothetical: it made 74% of the first ramp and soak runs 400s, so those
 * runs measured the request validator and would have been reported as a strategy result.
 * Normalising in one place is the fix for the class of bug, not for the two call sites.
 */
function idOf(entry) {
  return typeof entry === "string" ? entry : String(entry.id ?? entry);
}

export function sectionPools(hot, all) {
  return { hot: hot.map(idOf), all: all.map(idOf) };
}

export function claim({ baseUrl, sectionId, bearer, key, tag }) {
  const res = http.post(
    `${baseUrl}/api/v1/registrations`,
    JSON.stringify(key ? { sectionId, idempotencyKey: key } : { sectionId }),
    {
      headers: {
        "Content-Type": "application/json",
        ...(bearer ? { Authorization: bearer } : {}),
      },
      tags: { scenario: tag },
    },
  );

  if (res.status === 201) counts.created.add(1);
  else if (res.status === 409) counts.conflict.add(1);
  else if (res.status === 503) counts.shed.add(1);
  else {
    counts.other.add(1);
    if (res.status === 0) network.add(1);
    else byStatus[res.status]?.add(1);
    if (!reported && __ENV.DEBUG_STATUS === "1") {
      reported = true;
      // eslint-disable-next-line no-console
      console.warn(
        `unexpected ${res.status}${res.error ? ` (${res.error} ${res.error_code ?? ""})` : ""}: ` +
          `${String(res.body).slice(0, 300)}`,
      );
    }
  }
  claimMs.add(res.timings.duration);

  check(res, {
    "201 or 409": (r) => r.status === 201 || r.status === 409,
  });
  return res;
}
