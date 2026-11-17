# SeatLock

**A course-registration service that cannot oversell a seat — and the measurements that prove it.**

Ten thousand students. One 30-seat section. Registration opens at 09:00:00. The system has to
answer *"is there a seat left?"* tens of thousands of times in a few seconds, and it must never
answer *yes* twice for the same seat.

This repo builds that claim path **four different ways** — naive, transactional, atomic-guard, and
Redis-admission — and benchmarks each on the same workload, seed and hardware. All four are
implemented, and all four run through the same invariant suite. The interesting result is already
clear: it is not that the correct version is correct, it is **what correctness costs**.

> Status: Week 4 of 4 — **the evidence track is complete.** All four strategies are implemented and
> green on the invariant suite; the campaign of 2026-11-11 measured V0, V1, V1b and V2a on one dataset
> (18 arms), and chaos #1–#3 pass. The headline: on a 100 → 2 000 claims/s ramp, zero oversell for
> V1/V1b/V2a with p99 **2.8 s** for V2a, 6.0 s for V1b, and V1 pinned at its 60 s client cap.
> Still open: the campaign report with graphs, OpenAPI, CI. See
> [What is left](#what-is-left).

---

## The result so far

All numbers are read back **from MongoDB**, not from API responses — an API can return `201` for a
claim the database should have refused, and that is the entire bug.

| Case | V0 — naive | V1 — transactional |
|---|---|---|
| 300 students, **1 seat** | **54 winners** | **1 winner** |
| 300 students, **50 seats** | **298 booked** (6× capacity) | **50 booked** |
| 500 students burst, 30 seats | **367 booked** (12× capacity) | **30 booked** |
| 50 replays of one idempotency key | 1 row, but `seatsBooked` = 50 | 1 row, `seatsBooked` = 1 |

V0 is the control and is *supposed* to lose — it exists to prove the bug is real. The numbers above
are the proof, reproducible from a fixed seed and a two-command workload.

## What correctness costs

Same 500-student burst, V1, fresh seed:

| Section state | p50 | p95 | p99 |
|---|---|---|---|
| **Full** (1 seat, 499 rejected) | 62 ms | 562 ms | **604 ms** |
| **Scarce** (30 seats, 470 contended) | 62 ms | 12 300 ms | **12 310 ms** |

The expensive case is not the sold-out section — it is the section *with a couple of seats left*.
There, 30 transactions commit and 470 contenders collide on the same document; every `WriteConflict`
becomes a `TransientTransactionError` and the driver replays the whole transaction body. The
1-seat case is 20× cheaper because 499 requests fail on a cheap snapshot read instead.

That 20× gap is the project. V1b and V2 exist to close it without giving up zero oversell.

**V1b already closes most of it.** Same 500 students, same section, offered at a fixed 100 claims/s
so every request is served:

| Section | V1 p50 | V1 p99 | V1b p50 | V1b p99 |
|---|---|---|---|---|
| 30 seats, 470 contended | 133.5 ms | **13 466 ms** | 91.2 ms | **125 ms** |

Both versions sell exactly 30 seats and neither oversells. The difference is that V1 asks the
driver to replay a transaction on every conflict, and V1b asks a single document to answer one
question atomically ([ADR-0002](docs/adr/0002-transaction-vs-atomic-guard.md)).

## How it is proven

The invariant suite is version-agnostic: it reads `SEAT_STRATEGY` from the environment, boots the
real app against a real MongoDB replica set and Redis, fires *K* simultaneous claims from *K*
distinct students, then reads the truth back from the database.

```bash
SEAT_STRATEGY=v1 pnpm test:invariants   # green: 1 winner, 50 of 300, one row per key
pnpm test:invariants                    # red: SEAT_STRATEGY defaults to v0, the control
```

In PowerShell, set it first: `$env:SEAT_STRATEGY='v1'`.

It asserts, every time:

- **Safety** — `active registrations ≤ capacity`, always
- **Exactly-one-winner** — 1 seat, 300 concurrent → exactly 1 success
- **Fill** — 50 seats, 300 concurrent → exactly 50 successes
- **Idempotency** — one key × 50 → one row, one seat, same answer
- **No silent failure** — every response is `201` or `409`; no `5xx`, no dropped connections
- **Cache agrees** — the denormalised `seatsBooked` equals the row count

The same file was red on V0 and green on V1 **without a single assertion being edited**. A gate you
can make green by editing the test is not a gate.

## The interface

The front-end is not a form around a `POST`. It is the instrument a student uses while the clock
runs, and it is built to make state legible rather than decorative:

- **Catalogue grouped by course.** Five sections of `CS201` are one choice with five times, not five
  unrelated rows. Each course band carries an aggregate seat meter; each section row carries its own.
- **Seats are occupancy, not emptiness.** The meter fills as the section fills, and the number turns
  amber then red on the same thresholds the claim path uses.
- **Clash detection from real times.** `schedule.days` / `start` / `end` are turned into intervals;
  a conflicting row is labelled with the course it collides with and its claim button is disabled.
- **Preview before commit.** Hovering a row — or moving with `j` / `k` — draws that section, dashed,
  on the week grid. Amber means it would clash. `Enter` claims the selected row; `/` focuses search.
- **Claim per section, no cart.** A failed claim keeps its idempotency key and can be retried
  without risking a second booking.
- **Honest liveness.** Seat counts poll every 5 s and the toolbar says how old the data is; a
  background tab does not poll at all, so the observer is not load on the system being measured.
- **`/status` is admin-only.** Signed out → login. Signed in without the role → `404`, not a
  "forbidden" page, so the surface is not confirmed to exist. The nav link is not rendered at all.

22 Playwright tests cover the desk and phone layouts, including the status gate from both sides,
the timetable's arrow keys, and the theme surviving a reload.

## Architecture

```mermaid
flowchart LR
  K6["k6<br/>herd / baseline"] --> API["NestJS API<br/>SEAT_STRATEGY"]
  WEB["Next.js web"] --> API
  API -->|"V0: read-check-write<br/>V1: transaction"| MONGO[("MongoDB<br/>replica set")]
  API -.->|"V2: Lua admission gate"| REDIS[("Redis")]
  API --> MET["/metrics"]
```

MongoDB is the source of truth in every version (see [ADR-0001](docs/adr/0001-source-of-truth.md)).
Redis is an admission budget, never a ledger — which is why a reconciler can always rebuild it.
Full component and sequence diagrams: [`docs/architecture.md`](docs/architecture.md).

## The version ladder

| Version | Strategy | Hypothesis | Measured outcome |
|---|---|---|---|
| **V0** | read → check → write | "this oversells" | 367 registrations on 30 seats |
| **V1** | multi-doc transaction, snapshot + majority | "correct, but contention-bound" | 0 oversell; p99 12.3 s on hot sections |
| **V1b** | single-doc `$expr` guard + compensation | "faster, but leaks on crash" | 0 oversell; **p99 125 ms** on the fill where V1 took 13.5 s |
| **V2** | Redis Lua `DECR`-with-floor + reconciler | "high throughput, eventually consistent" | 0 oversell; **p99 2.8 s** on the ramp and **12 ms** on a 10-minute soak at 400 claims/s |

### The campaign, 2026-11-11

One seed, one dataset (41 courses, 201 sections), one binary, four strategies. The ramp offers
100 → 500 → 1 000 → 2 000 claims/s for 25 s; the soak holds 400 claims/s for 10 minutes.

| | V0 naive | V1 transaction | V1b guard | V2a gate |
|---|---|---|---|---|
| **Ramp** oversold seats | **38** | 0 | 0 | 0 |
| **Ramp** p99 | 2.9 s | 60 s¹ | 6.0 s | **2.8 s** |
| **Soak** p99 (10 min) | — | — | 2.8 s | **12 ms** |
| Counter vs rows after the run | +43 | 0 | 0 | 0 |

¹ k6's own request cap, not server latency: 950 of 84 015 attempts were abandoned by the client while
the server finished them. V1's 11 499 `created` is smaller than its 12 275 rows for the same reason.

The artifact is `load/results/campaign-2026-11-11T06-08-19-080Z/` — one JSON per arm plus
`summary.json`. It is gitignored on purpose: the reports cite it, the repo does not carry 18 runs of
raw k6 output. `pnpm --filter @seatlock/api campaign` regenerates it, and
[`docs/report/campaign.md`](docs/report/campaign.md) documents how.

## What is left

The engine and the evidence are done. What remains is the write-up and the interface.

| | state |
|---|---|
| Strategy implementations | **done** — V0, V1, V1b, V2a, V2b |
| Invariant suite | **green on V0 (red by design, as the control), V1, V1b, V2a and V2b** — same file, no assertion edited ([evidence](docs/report/evidence/), re-captured 2026-11-12) |
| Reconciler (boot + 30 s sweep, settled-since-count guard + quiet window + CAS) | **done** — repair measured at 3.2 s, bound 10 s ([report](docs/report/reconciler-and-chaos-1.md)); the ramp then found it overselling and the fix went 71 → 6 → **0** oversold ([report](docs/report/ramp-oversell.md)) |
| Chaos #1 — kill between guard and insert (V1b) | **done** — leaked seat reconciled, zero oversell |
| Chaos #2 — kill after commit, before the response | **done** — retry returns the original registration ([report](docs/report/chaos-2-and-3.md)) |
| Chaos #3 — Redis stopped mid-flight | **done** — V2a sells exactly capacity and stays full; V2b sheds every claim and writes nothing; both recover ([report](docs/report/chaos-2-and-3.md)) |
| V0/V1/V1b/V2a campaign on the current dataset | **done** — 18 arms, `load/results/campaign-2026-11-11T06-08-19-080Z/` |
| V2a under load | **done** — p99 2.8 s on the ramp, 12 ms on the soak, zero oversell |
| V2a vs V2b | **done** — the difference is the Redis-outage fault test, not a load run (chaos #3) |
| Front-end: catalogue, week grid, claim flow, admin-only `/status` | **done** — 22 Playwright tests (desktop + mobile); visual remake landed in five slices |
| ADR-0004 — herd connection shaping | **done** — [written up](docs/adr/0004-measuring-the-herd.md) |
| Campaign report with graphs | **open** — next, by request |
| OpenAPI 3.1, CI | **open** |
| Deployment | **artefacts ready, URLs pending** — free-tier path (Vercel + Render + Atlas M0 + Upstash) written out in [docs/deploy.md](docs/deploy.md) |
| Elective lottery (BullMQ), waiting room, add/drop | **cut** — `docs/PLAN.md` §11 |


## Repo layout

```
apps/api          NestJS 10 · auth, catalogue, four claim strategies, reconciler, /metrics, chaos flags
apps/web          Next.js 15 · catalogue, week grid, section page, claim flow, admin-only /status
packages/shared   zod contracts + types shared by both
infra/            docker-compose: MongoDB replica set (rs0) + Redis 7
load/k6           herd.js (exactly-one-winner / fill) · baseline.js (sustained load) · lib/burst.js
scripts/          health.mjs — the infra spike gate
docs/             PLAN.md (authoritative plan), architecture, ADRs, gate reports, evidence
```

## Running it

Prerequisites: Node 22+, pnpm, Docker, and [k6](https://k6.io) for the load profiles.

```bash
pnpm install
pnpm infra:up                        # MongoDB replica set + Redis
pnpm health                          # asserts RS primary, a real transaction, and the Lua floor
pnpm seed                            # 10k students, 41 courses, 201 sections — deterministic
pnpm dev                             # web :3000 + api :3001, both watching
```

`pnpm seed` prints the section ids you need for the race workloads (`race section` has capacity 1).

The claim strategy is selected per deployment, so the *same* workload can be replayed against every
version. `pnpm dev` runs the API as **V0** unless `SEAT_STRATEGY` says otherwise — the control arm
is the default the invariant suite expects to fail:

```bash
$env:SEAT_STRATEGY='v1'; pnpm dev     # PowerShell
SEAT_STRATEGY=v1 pnpm dev             # bash
```

A built process reads the same variable: `SEAT_STRATEGY=v1 node apps/api/dist/main.js`.

### Deploying

The free-tier path is written out click by click in [docs/deploy.md](docs/deploy.md): web on Vercel,
API on Render as a Docker image (`apps/api/Dockerfile`), MongoDB on Atlas M0, Redis on Upstash. The
deployed instance runs **V2a** (`SEAT_STRATEGY=v2` with `SEAT_FAIL_MODE=open`), so a Redis outage
costs throughput instead of correctness. The API is a container rather than a serverless function
because the reconciler is an interval, the gate holds a Redis connection, and mongoose connects at
boot.

A seeded catalogue is green everywhere, so the amber and full states never appear. They have to be
earned: `pnpm --filter @seatlock/api demo:prep -- --base <api-url>` fills sections with **real
claims** from seeded students, because writing `seatsBooked` by hand is undone by the reconciler on
its next sweep.

## Measuring

```bash
# 500 distinct students, one section, all firing at t=0
SECTION_ID=<id> STUDENTS=500 k6 run load/k6/herd.js

# 100 VUs for 3 minutes, 80/20 hot-section skew
VUS=100 DURATION=3m k6 run load/k6/baseline.js
```

Runs write a summary JSON to `load/results/` and print the status mix. `pnpm seed` is one-time
catalogue setup — students, terms, 201 sections — and does **not** run between arms. The campaign
resets instead: registrations deleted, `seatsBooked` zeroed, the gate's Redis keys dropped, and only
while the API is stopped. That gives every arm identical seat state without re-hashing ten thousand
passwords, and without a reset endpoint in a running system.

The whole matrix (V0 → V2b × full/scarce/burst) has one entry point:

```bash
pnpm --filter @seatlock/api campaign     # mints tokens, seeds, runs each arm, reads Mongo back
```

Every number is scraped **after** the run: `serverStatus.transactions` for commit/abort counts,
`cmdstat_*` deltas for Redis, and an aggregation over `registrations` for oversell. A run that
cannot satisfy its own contract — wrong strategy, a shed rate above the cap, a missing token — is
printed as `INVALID` rather than averaged in.

## Docs

| | |
|---|---|
| [`docs/PLAN.md`](docs/PLAN.md) | the 4-week plan — authoritative for scope and gates |
| [`docs/architecture.md`](docs/architecture.md) | components, request path, measurement loop |
| [`docs/report/v0-gate.md`](docs/report/v0-gate.md) | the oversell, quantified, plus the baseline |
| [`docs/report/v1-gate.md`](docs/report/v1-gate.md) | zero oversell and the price of it |
| [`docs/report/v1b-gate.md`](docs/report/v1b-gate.md) | the same guarantee without the transaction |
| [`docs/report/reconciler-and-chaos-1.md`](docs/report/reconciler-and-chaos-1.md) | the crash leak, and the repair that closes it |
| [`docs/report/evidence/`](docs/report/evidence/) | raw k6 summaries and failing-test captures |
| [`docs/adr/`](docs/adr/) | architecture decision records |

Every claim in those reports is backed by an artifact in `docs/report/evidence/`. The threats to
validity — single host, synthetic data, one MongoDB node — are written down rather than omitted.

## Stack

Next.js 15 · NestJS 10 · MongoDB 7 (single-node replica set: transactions need it) · Redis 7 ·
k6 · pnpm workspace · TypeScript · BullMQ for the elective lottery (*planned, not built*)

## License

None chosen yet — treat the code as all rights reserved until one is added.
