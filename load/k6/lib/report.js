/**
 * The one place a k6 run becomes a JSON file.
 *
 * `handleSummary` runs in k6's JS runtime, so it can write the file itself — the campaign
 * does not have to parse a directory name or a console log. `OUT_FILE` is set by the
 * runner; without it the summary is only printed, which is what an ad-hoc run wants.
 *
 * Offered vs admitted is the distinction PLAN §7.2 asks for, and the three rates mean
 * different things:
 *
 *   offered_rps_derived  the demand k6 scheduled, including iterations it could not start
 *   answered_rps         responses received (every one of them, 503s included)
 *   admitted_rps         requests the server made a decision about: 201 + 409. A 503 is a
 *                        shed — V2b refusing to guess — and counting it as admitted would
 *                        make "the gate is down" look like throughput.
 */

function num(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function round(value, digits = 1) {
  const scale = 10 ** digits;
  return Math.round(num(value) * scale) / scale;
}

export function summarise(data, meta) {
  const metrics = data.metrics;
  // Claim latency, not every HTTP request in the run: the herd's warm-ups are round trips
  // that never touched the claim path.
  const duration = metrics.claim_ms?.values ?? metrics.http_req_duration?.values ?? {};
  const fire = metrics.herd_fire_at_ms?.values;
  const seconds = num(data.state?.testRunDurationMs) / 1000;
  const iterations = num(metrics.iterations?.values?.count);
  const dropped = num(metrics.dropped_iterations?.values?.count);
  const created = num(metrics.register_created?.values?.count);
  const conflict = num(metrics.register_conflict?.values?.count);

  const summary = {
    ...meta,
    duration_s: round(seconds),
    iterations,
    dropped_iterations: dropped,
    offered_rps_derived: round((iterations + dropped) / seconds),
    answered_rps: round(iterations / seconds),
    admitted_rps: round((created + conflict) / seconds),
    created_rps: round(created / seconds),
    http_rps: round(metrics.http_reqs?.values?.rate),
    created,
    conflict,
    shed: num(metrics.register_shed?.values?.count),
    other: num(metrics.register_other?.values?.count),
    /** Non-contract statuses, individually. Empty is the healthy case. */
    errors: {
      "400": num(metrics.register_400?.values?.count),
      "401": num(metrics.register_401?.values?.count),
      "403": num(metrics.register_403?.values?.count),
      "404": num(metrics.register_404?.values?.count),
      "429": num(metrics.register_429?.values?.count),
      "500": num(metrics.register_500?.values?.count),
      network: num(metrics.register_network?.values?.count),
    },
    vus_max: num(metrics.vus_max?.values?.max),
    /**
     * How wide the herd really was: the last claim left its VU this many ms after the
     * first. A burst that spread over seconds is not a burst, and a reader should be able
     * to see that in the numbers instead of taking the profile's word for it.
     */
    fire_spread_ms: fire ? Math.round(num(fire.max) - num(fire.min)) : null,
    p50_ms: round(duration.med),
    p95_ms: round(duration["p(95)"]),
    p99_ms: round(duration["p(99)"]),
    max_ms: round(duration.max),
    failed_pct: round(num(metrics.http_req_failed?.values?.rate) * 100, 2),
  };

  const line =
    `${meta.profile} ${meta.version} admitted=${summary.admitted_rps}/s ` +
    `created=${summary.created} conflict=${summary.conflict} shed=${summary.shed} ` +
    `other=${summary.other} p50=${summary.p50_ms} p95=${summary.p95_ms} p99=${summary.p99_ms}` +
    (summary.fire_spread_ms === null ? "" : ` fire_spread=${summary.fire_spread_ms}ms`);

  const out = { stdout: `\n${line}\n` };
  if (__ENV.OUT_FILE) out[__ENV.OUT_FILE] = JSON.stringify(summary, null, 2);
  return out;
}
