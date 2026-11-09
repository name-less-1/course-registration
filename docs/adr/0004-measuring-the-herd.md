# ADR-0004: Measure the herd's simultaneity, do not assume it

- **Status:** Accepted
- **Date:** 2026-11-09
- **Deciders:** solo project
- **Related:** [ADR-0002](0002-transaction-vs-atomic-guard.md), PLAN §7, PLAN §8

## Context

Every load number in this repo rests on one claim: *N students claimed at the same instant*. If
they did not, the run measured a queue, and a queue is exactly the thing the strategies are being
compared on. So the first job of the harness is to make simultaneity real, and the second is to
prove it.

`herd.js` uses `per-vu-iterations` with a single iteration, which is supposed to mean "every VU
fires once, as soon as it can". On Windows it did not mean that. Measured with a trivial
`GET /health`:

| delivery | answers | refused |
|---|---|---|
| 500 VUs dialing at `t=0` | 296 | **204** `ECONNREFUSED` |
| 500 VUs dialing 1 ms apart | 500 | 0 |

The natural reading — "the API sheds connections under load, so V2's gate is working" — is wrong,
and the way to know it is wrong is a control. A bare Node server with `listen(..., 4096)` and no
SeatLock code refuses the same burst. So the ceiling is the host's SYN/accept path, not the
application and not the listen backlog. k6 reports those 204 refusals as `other`, which lands in
the results table as an error rate the API never produced.

This matters more than a normal harness bug, because it is **biased**: refusals arrive at the
front of the burst, so the requests that fail are the ones that would have been first to the
document. A harness that drops them systematically understates contention and overstates
throughput — the direction that flatters the project.

## Options

| | How the burst is delivered | Cost |
|---|---|---|
| **A. Accept the ramp** | raise VUs gradually and call the peak the herd | cheap, but the claims land over seconds; the run measures a queue and cannot be compared to V1's or V2's earlier numbers |
| **B. Warm, then barrier** | open one connection per VU on a small stagger, hold every VU until one wall-clock instant, fire all claims over sockets that already exist | 500 extra `GET /health` requests per run, excluded from the claim mix; a measured (not assumed) fire spread |
| **C. Move the generator** | run k6 on Linux, or in a container on this host | the real fix for the host's limit, and the only option that scales past a few thousand VUs; unavailable today without a second machine |

## Decision

**B, with the fire spread recorded as part of the run's contract.**

1. **Warm on a stagger, fire at a barrier.** Each VU dials at `(__VU - 1) * WARM_STAGGER_MS`
   (default 2 ms) and issues one `GET /health`. That is 500 dials spread over ~1 s — comfortably
   under the accept rate that failed above — and it leaves each VU holding an established socket.
2. **Every VU then sleeps until the same absolute instant**, computed from a shared start time and
   compensating for the stagger it has already slept. `BARRIER_MS` (default 1500) is chosen long
   enough for the slowest dial and short enough that the server's 5 s `keepAliveTimeout` never
   reaps a warmed socket.
3. **The spread is emitted, not asserted.** `herd_fire_at_ms` is a k6 `Trend` of the wall-clock
   time at which each VU's claim actually left. The summary reports its min/max/spread, so a run
   whose window is wide is visible as wide instead of being described as a burst.
4. **Warm-up traffic is tagged and excluded.** The warm requests carry `phase: warm` and are not
   part of the claim counters. They hit `/health`, which reads nothing hot.
5. **The staging parameters are inputs**, `WARM_STAGGER_MS` and `BARRIER_MS`, so a campaign can
   run a ten-second version of the same code path before spending minutes on the real one.

## The guarantee

> A herd run's claims are delivered inside a window the run reports. If `fire_spread_ms` is small
> relative to the section's decision path, the run is a burst. If it is not, the run says so.

The first verified run after this change, 500 students on a capacity-1 section:

```
created=1  conflict=499  other=0  fire_spread=5ms
```

## Residual assumption

The stagger is a rate, and the rate is bounded by the same host that failed at 500 simultaneous
dials. At 2 ms, dialling completes at ~500 connections/s, which this machine accepted; the
relationship is `WARM_STAGGER_MS >= 1000 / accepted_dials_per_second`, and it must be re-measured
before a campaign at 1,000 or 2,000 VUs rather than scaled on faith. Above a few thousand the
answer is option C, not a longer stagger: past a certain point the barrier outlasts
`keepAliveTimeout` and warmed sockets are closed underneath the herd.

## Consequences

- `fire_spread_ms` belongs in every herd table in `docs/report/`, next to the strategy and the
  section. Without it the word "simultaneous" is unbacked.
- The harness now has a cost per run: one extra request per VU before the burst. That is visible,
  bounded, and excludes itself from the measurement.
- Nothing in `apps/` changed. This is a decision about what the numbers mean, not about the
  product — which is why it is an ADR: the alternative was to explain a 204-refusal wall as a
  finding.
- Any future "the API refused connections" observation now has a control: the bare-server probe.
  Run it before believing the finding.
