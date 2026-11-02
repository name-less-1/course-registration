# V0 gate — the oversell is real

**Date:** 2026-11-02 · Week 1 gate (README §10)
**Status:** **PASSED** — V0 oversells catastrophically under concurrency, and the
invariant suite that will police V1/V1b/V2 is in place and red against V0.

---

## 1. What the gate had to prove

> **Gate:** V0 oversells at 100 VUs. Bug proven; baseline recorded.

V0 is the control in the experiment (README §5). It is *supposed* to be wrong:

```ts
const section = await this.sections.findById(sectionId);      // read
if (section.seatsBooked >= section.capacity) throw Conflict;  // check
await this.sections.updateOne({ _id }, { $inc: { seatsBooked: 1 } });  // write
await this.registrations.create({ studentId, sectionId, status: "active" });
```

Between the read and the write, every other request sees the same
`seatsBooked`. This document records how bad that is, so that the later
versions have something to be measured against.

Deliberately **not** fixed in this change: read-check-write is the bug under
study. The only V0 change this week was mapping the duplicate-key error
(`E11000`) to `409`, so a duplicate is not miscounted as a server fault.

## 2. Where it ran

| | |
|---|---|
| CPU / RAM | AMD Ryzen 7 7435HS, 8C/16T · 23.7 GB |
| OS | Windows 11 26H2, build 26300 |
| Node | v24.13.0 |
| k6 | v2.3.0 (windows/amd64) |
| MongoDB | 7.x, single-node replica set `rs0` (Docker) |
| Redis | 7-alpine (Docker) |
| API | NestJS 10, one process, prod build (`node dist/main.js`), `SEAT_STRATEGY=v0` |
| Data | `pnpm seed`, deterministic (SEED=42): 10k students, 41 courses, 201 sections, 10 hot |

Generator and system under test share one machine. That is the first threat to
validity (§6) and the reason every number below is a *lower* bound on what
distributed clients would produce.

## 3. Two independent measurements

The same defect, probed two ways: from inside the process (fast, repeatable,
CI-able) and from outside with k6 (the harness that will be used for the whole
V0/V1/V1b/V2 campaign).

### 3.1 The invariant suite — `pnpm test:invariants`

`apps/api/test/invariants.e2e-spec.ts` boots the real `AppModule` against the
real Mongo replica set and Redis, mints 300 student tokens with the app's own
`JwtService` (no bcrypt in the measurement path), fires all 300 claims at one
section simultaneously, then reads the truth back **from Mongo** rather than
trusting the HTTP responses.

These are the README §4.3 invariants. They assert, and V0 fails them:

| Test | Section | Result on V0 |
|---|---|---|
| **Exactly-one-winner** (1 seat, 300 concurrent) | cap 1 | **54 winners** — oversell **53** |
| **Fill** (50 seats, 300 concurrent) | cap 50 | **298 created** — oversell **248** |

Across three runs the winner count was 54, 54 and 92: the exact number depends on how many
reads slip in before the first write lands, which is a scheduler race inside a race. It was
never 1.

Raw observations from the run:

```json
{"capacity":1,  "students":300,"created":54, "conflict":246,"other":0,"retries":80,"active":54, "seatsBooked":54, "oversell":53}
{"capacity":50, "students":300,"created":298,"conflict":2,  "other":0,"retries":0, "active":298,"seatsBooked":298,"oversell":248}
```

The 1-seat case is the headline: **54 students hold the same single seat**.
That is not a tuning problem — it is the absence of an atomic decision.

Note the `retries` field: 80 of 300 connections were reset by Windows' accept
queue before they reached the server and were retried (see §6). `ECONNREFUSED`
means the request never arrived, so a retry cannot manufacture a duplicate
claim — it only lets the herd finish arriving. The 54 winners are real claims
that Mongo accepted.

Raw output of the failing run: [`evidence/v0-invariants.txt`](./evidence/v0-invariants.txt).

### 3.2 k6 herd — `load/k6/herd.js`

External clients, distinct logins per VU, all firing at t=0 (`per-vu-iterations`).

| Section capacity | Students | `created` | `conflict` | transport errors | Active in Mongo | **Oversell** |
|---|---|---|---|---|---|---|
| 30 | 500 | 367 | 41 | 92 | 367 | **337** |
| 33 | 500 | 184 | 143 | 173 | 184 | **151** |
| 24 | 1000 @ 1000/s | 41 | 768 | 192 | 41 | **17** |

The 500-student burst on a **30-seat section produced 367 registrations — 12×
capacity**. Verified directly in Mongo:

```
cap 30  booked 367  active 367  oversell 337
```

Raw summaries: [`evidence/`](./evidence/) — `herd-burst-*`, `herd-rate-*`.

The same section could not be oversold at a *steady* 100 req/s (30 created, 471
conflicts): at low arrival rates the read-check-write completes fast enough to
serialise. **The bug needs simultaneity, not volume** — which is exactly the
registration-day shape (all students at 09:00:00), and is why `herd.js` defaults
to burst mode.

The rate-based row is the weakest: 192 connection refusals mean only 809 of
1000 attempts reached the server, so its "17" is a floor over a partial herd.
The burst rows are the evidence.

## 4. What was learned

1. **The defect is real, reproducible, and persists.** No automatic repair
   exists: 367 rows on a 30-seat section stay there until a human or the
   reconciler touches them. This is the motivating damage for the whole project.
2. **Concurrency shape matters more than load.** 500 simultaneous students
   oversold 12×; 1000/req/s did not. Any benchmark that reports only "requests
   per second" would have missed this entirely — the campaign must report
   *offered simultaneity* alongside rate.
3. **V0 leaks a seat even when the index saves it.** On the duplicate-key path
   the `$inc` has already run before the insert fails, so the counter drifts
   above the row count. Measured once the idempotency invariant existed: fire
   one key 50× at a 50-seat section and V0 leaves **1 row with
   `seatsBooked: 50`** — 49 phantom seats, no error surfaced to anyone. This is
   the same class of leak V1b must compensate for (README §5, V1b), and the
   reason V1 keeps the `$inc` and the insert inside one transaction.
4. **The unique index is not a safety net for oversell.** It enforces
   *one row per student per section*, not *active ≤ capacity*. Two different
   students can both win the same seat.

## 5. The suite that now exists

```
pnpm --filter @seatlock/api test:invariants
```

- `exactly-one-winner` — 1 seat, 300 concurrent, exactly 1 success. **Red on V0.**
- `fill` — 50 seats, 300 concurrent, exactly 50 successes, no oversell. **Red on V0.**

The assertions are version-agnostic: they take `SEAT_STRATEGY` from the
environment and will go green on V1 without being edited. A gate that can be
made green by editing the test is not a gate.

Checks performed by every assertion:

| Invariant | Assertion |
|---|---|
| Safety | `active(s) ≤ capacity(s)` |
| Exactly-one-winner | `created == 1` for a 1-seat section |
| Fill | `created == capacity` |
| No silent failure | every response is `201` or `409` — no `5xx`, no transport loss |
| Cache agrees | `seatsBooked == active` |

## 6. Threats to validity

| Threat | Effect | Mitigation |
|---|---|---|
| Generator and SUT on one machine | Latency inflated, throughput deflated | Same conditions for V0/V1/V1b/V2, so comparisons hold; record absolute floor as a lower bound |
| Windows accept-queue resets under instant bursts | 92–192 refused connections per 500-VU run | Retried at the transport layer (never reached the server ⇒ cannot fabricate a claim); counted in every observation as `retries`; k6 `other` bucket records it |
| Single Mongo node | No failover, no read preference effects | Out of scope for Week 1; revisit for chaos (§8) |
| Catalog saturation | After ~10 s of a 100-VU run, most sections are full and traffic is rejection-bound | Every campaign run starts from a fresh deterministic `pnpm seed`; the profile is identical across versions |
| Synthetic data | No real student behaviour | Fixed seed, documented skew (80/20) |

## 7. Baseline (V0 latency floor)

`load/k6/baseline.js` — 80/20 hot skew (README §7.1), each run from a fresh `pnpm seed`,
API in prod build (`node dist/main.js`), k6 on the same host.

| VUs | Duration | Throughput | `created` | `conflict` | transport errors | p50 | p95 | p99 |
|---|---|---|---|---|---|---|---|---|
| 10 | 30 s | **594 rps** | 1,684 | 16,867 | 0 | **12.5 ms** | 32.8 ms | **39.0 ms** |
| 100 | 3 min | **704 rps** | 9,691 | 125,396 | 0 | **119.5 ms** | 248.8 ms | **274.2 ms** |

Raw summaries: [`evidence/baseline-vus10-30s.json`](./evidence/baseline-vus10-30s.json),
[`evidence/baseline-vus100-3min.json`](./evidence/baseline-vus100-3min.json).

**V0's ceiling on this machine is ~700 rps, and it fails on latency before it fails on
throughput.** Ten times the offered load buys 18% more throughput and multiplies p99 by 7.
That is the shape of a saturated single process, not of a system that is merely busy.

**The 100-VU p99 is rejection latency, not claim latency.** Ten hot sections × ~30 seats
are gone inside the first second; from then on the run is almost entirely `409`s. The honest
floor for the claim path itself is the 10-VU run's p50 of 12.5 ms — and even that mixes
successes with rejections (1,684 creates vs 16,867 conflicts, because 10 students can only
hold 10 × 201 student-section pairs no matter how much they retry).

**Zero transport errors in both runs.** The 92–192 refused connections in §3.2 are specific
to *instant burst* connection arrival; constant-VU and arrival-rate profiles never trigger
them. So: burst mode stays, but only where it is the point (overselling); the campaign
proper uses rate profiles.

**Reproducible at the operating point.** An earlier 100-VU run, taken before the percentile
fix, recorded 9,568 created / 114,375 conflicts / p95 271 ms — the same saturation with a
different random draw. These are not one-off numbers.

Why this matters for the ladder: any version that claims to beat V0 has to show both sides.
A correctness fix that costs 10× p99 on a hot section is a real result, not a reason to
quietly change the workload.

## 8. Reproduce

```powershell
pnpm infra:up                      # Mongo RS + Redis
pnpm health                        # RS primary, transaction, Lua floor
pnpm seed                          # deterministic catalog; prints hot/race ids
pnpm --filter @seatlock/api build
cd apps\api; node dist/main.js     # prod build, SEAT_STRATEGY=v0

# in-process invariants (expect: red on V0)
pnpm --filter @seatlock/api test:invariants

# external burst
$env:SECTION_ID='<hot section id from seed>'; $env:STUDENTS='500'
& "C:\Program Files\k6\k6.exe" run load/k6/herd.js
```

Verify damage from the database, not from the API:

```powershell
docker exec seatlock-mongo mongosh --quiet --eval "
  db = db.getSiblingDB('seatlock');
  const s = db.sections.findOne({_id: ObjectId('<id>')});
  const a = db.registrations.countDocuments({sectionId: s._id, status:'active'});
  print('cap', s.capacity, 'booked', s.seatsBooked, 'active', a, 'oversell', a - s.capacity);
"
```

## 9. Next

V1 — the same invariants, green, with `readConcern: snapshot` /
`writeConcern: majority` and a documented retry policy. The interesting number
will not be "0 oversell" but **what correctness costs** in p99 and throughput on
the hot sections.
