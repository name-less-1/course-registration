# The campaign — four strategies, one workload, one dataset

**Status:** running. This document is the methodology and the harness record; the result tables are
appended from the summary JSON when the run completes. Every number in them will be read out of
`load/results/<campaign-id>/`, not typed from memory.

---

## 1. What is being compared

Four implementations of the same decision, behind the same endpoint, selected by `SEAT_STRATEGY`:

| Version | Decision | Guarantee |
|---|---|---|
| **V0** | read → compare → increment → insert, non-atomic | **oversells on purpose.** The control: if this does not oversell, the workload is not concurrent and nothing else in the table means anything |
| **V1** | `withTransaction`, read-then-write, snapshot reads | zero oversell; pays `WriteConflict` + driver replay on one hot document |
| **V1b** | atomic guard `findOneAndUpdate({ $expr: { $lt: [...] } }, { $inc })` then insert | zero oversell; accepts a one-seat leak if the process dies between guard and insert (closed by the reconciler, [ADR-0002](../adr/0002-transaction-vs-atomic-guard.md)) |
| **V2a** | V2 Lua budget in front of V1b, `SEAT_FAIL_MODE=open` | zero oversell; when Redis is absent it *bypasses* to V1b |
| ~~V2b~~ | same code, `SEAT_FAIL_MODE=closed` | zero oversell; when Redis is absent it *sheds* with 503 |

**V2b is not in the load campaign, deliberately.** Its only difference from V2a is the branch taken
when Redis is unavailable, and with Redis healthy that branch is never entered — running it under
load would produce two identical columns and imply they were two systems. The branch is measured
where it exists: a Redis outage, [chaos #3](chaos-2-and-3.md).

## 2. Dataset, and why it is not re-seeded

10,000 students, 41 courses, 201 sections, one open term, 80/20 hot skew (PLAN §7.1). `pnpm seed`
runs **once**; it hashes 10,000 passwords, and doing that before every arm would churn every
section id and make the arms incomparable.

The campaign resets instead, with the API stopped:

```
registrations   deleteMany({})
sections        updateMany({}, { $set: { seatsBooked: 0 } })
redis           delete the gate's budget keys
```

No `POST /admin/reset` exists and none should: a reset endpoint in a running system is a loaded
gun. The operator talks to Mongo directly, only while nothing is serving.

Each arm then starts its own API process on the same dataset and waits for `/health` — which is
*after* the boot reconciliation, so a V2 arm can never start with an empty budget.

## 3. Profiles

| Profile | Shape | Question it answers |
|---|---|---|
| `herd-1` | 500 students, one instant, capacity 1 | exactly one winner, and whether the losers are told so |
| `herd-fill` | 500 students, one instant, capacity 50 | the same race with a contested section rather than a single seat |
| `baseline` | 200 claims/s for 3 min | sustained throughput and tail at a rate the generator can serve |
| `ramp` | 100 → 500 → 1000 → 2000 claims/s | where each design stops keeping up |
| `soak` | 400 claims/s for 10 min, V1b and V2a only | leaks, drift, RSS growth over time |

The soak is restricted to the two candidates: it is 20 of the campaign's ~55 minutes, and V0 is a
control with no claim to stability, V1 a reference that the earlier gate reports already show
collapsing under contention.

## 4. The harness is part of the result

### 4.1 A herd is warmed, then released

500 VUs dialling at `t=0` produced **204 `ECONNREFUSED`** on this host, and a bare Node listener with
a 4096 backlog refused the same burst — so the wall was the accept path, not SeatLock
([ADR-0004](../adr/0004-measuring-the-herd.md)). Each VU now dials on a 2 ms stagger, holds until one
barrier, then fires over an established socket, and every herd table carries `fire_spread_ms`: the
measured width of the window, so "simultaneous" can be checked rather than believed.

Refusals matter beyond tidiness: they land at the *front* of a burst, so the requests that fail are
the ones that would have reached the document first. A harness that silently drops them understates
contention — it flatters the system.

### 4.2 Two endpoints, two shapes, one 400-per-request bug

`GET /sections` returns sections with an `id` field; `GET /sections/hot` returns bare id strings.
`ramp.js` and `soak.js` read the hot list as objects, so every entry mapped to `undefined`,
`JSON.stringify` dropped `sectionId` entirely, and the API answered `400` from the request
validator — on **110,111 of 149,056 ramp iterations (74%)**.

That run was deleted rather than reported. It is worth stating why it is dangerous: the strategy
columns would have looked fine (zero oversell everywhere), the throughput would have been excellent,
and the numbers would have been measuring a Zod schema. `baseline.js` had already been patched for
the same bug and the fix never reached the other two — so the normalisation now lives in one place,
`sectionPools()` in `load/k6/lib/workload.js`, used by all three profiles (`05da203`).

### 4.3 Counters are not evidence

Every run is cross-checked three ways: k6's counters, the API's `registration_attempts_total`, and
`countDocuments({ sectionId, status: "active" })` read straight out of Mongo after the arm. The
tables in §6 use the Mongo number. A discrepancy is a failed run, not a rounding note.

### 4.4 The read-back has to wait for the system to stop moving

k6 gives up at its own timeout; the server does not. On `v1/ramp` the client stopped at 60 s with
946 claims still queued, and the read-back — counters first, rows second — straddled their commits.
It reported `seatsBooked` **8 below** the row count with **zero repairs**, which a transactional
write cannot produce: counter and row move together, so the only way to see them apart is to read
them at different times. That is a property of the instrument, not of the system.

So every arm now quiesces before it is measured: the harness waits until `seat_claims_in_flight` is
zero **and** `registration_attempts_total` has stopped changing across a sample (the gauge alone is
not enough — it empties between queued requests), stops the API, and only then reads Mongo. The wait
is recorded per run as `quiesceMs`; a run that hits the 90 s bound says so instead of pretending it
was settled.

## 5. What the campaign does not measure

- **Logins.** Tokens are minted from the API's own secret and passed in `TOKENS_FILE`; the API
  verifies them on every request. What is removed is 10,000 bcrypt comparisons in `setup()`, which
  measures the login path, not the claim path.
- **Network conditions.** Generator and system under test share one machine. Every absolute number
  here is a property of this laptop, and only the *differences between columns* travel.
- **A 3-node replica set.** Mongo runs as a single-node `rs0` (transactions need an RS, not three
  members). Primary stepdown cannot be exercised, and no number here includes election cost.
- **Persistence of the Redis budget.** The compose file runs Redis without AOF on purpose: a cache
  that cannot persist cannot go stale, and the budget is rebuilt from Mongo anyway ([chaos #3](chaos-2-and-3.md)).

## 6. Results

The numbers are in `load/results/campaign-2026-11-11T06-08-19-080Z/summary.json` — 18 arms across
V0, V1, V1b and V2a. They are written up here when the report pass starts, so that the tables and the
figures come from one artifact rather than from memory.

## 7. Threats to validity

| Threat | Reading |
|---|---|
| Generator and SUT on one host | Shared by every version. Directions are safe; absolute numbers are not portable. The ramp's top stages also exceed what this host can generate — `answered_rps`, `dropped_iterations` and the `other` breakdown are reported next to every ramp row rather than hidden. |
| One sample per cell | p99 varies run to run. Effects of the size reported here (seconds vs tens of milliseconds) survive that noise; a 10% difference would not, and is not claimed. |
| Synthetic catalogue | 41 courses is a small dataset. The hot-skew makes contention realistic; the catalogue's *size* is not measured. |
| Token reuse in arrival-rate profiles | With more requests than students, distinctness cannot be guaranteed. A duplicate-key `409` would be indistinguishable from a full section, so `created + conflict = iterations` is checked per run. |
| MongoDB `seatsBooked` is a cache | The truth is the row count, and the report uses it. Any drift is a finding, not a measurement error. |
