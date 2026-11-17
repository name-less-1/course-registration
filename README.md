# SeatLock

**Course registration that cannot oversell a seat — and the measurements that prove it.**

[**Live demo**](https://course-registration-jade.vercel.app/) · [API health](https://course-registration-ra9y.onrender.com/api/v1/health) · [Architecture](docs/architecture.md) · [Deployment](docs/deploy.md)

Ten thousand students. One 30-seat section. Registration opens at 09:00:00. The service has to
answer *"is there a seat left?"* tens of thousands of times in a few seconds, and it must never
answer *yes* twice for the same seat.

SeatLock builds that claim path **four ways** — naive, transactional, atomic-guard and
Redis-admission — and measures each on the same dataset, seed and host, with every result read
back **from MongoDB** rather than from API responses. An API can return `201` for a claim the
database should have refused; that is the entire bug.

The naive version oversells a 30-seat section by 12×. It is kept in the codebase on purpose, as the
control: it is what makes the other three numbers mean anything.

---

## Live demo

| | |
|---|---|
| **Web** | <https://course-registration-jade.vercel.app/> |
| **API** | <https://course-registration-ra9y.onrender.com> — [`/api/v1/health`](https://course-registration-ra9y.onrender.com/api/v1/health) |
| Student | `student@seatlock.test` / `seatlock123` |
| Admin — can open `/status` | `admin@seatlock.test` / `seatlock123` |

Web on Vercel, API on Render (Docker), MongoDB on Atlas M0, Redis on Upstash — all free tiers, so be
kind: the API sleeps after 15 minutes idle and takes about 50 s to wake. It runs **V2a**
(`SEAT_STRATEGY=v2`, `SEAT_FAIL_MODE=open`), so a Redis outage costs throughput instead of
correctness.

A freshly seeded catalogue is green everywhere, so the amber and full states have to be earned:
`pnpm --filter @seatlock/api demo:prep -- --base <api-url>` fills sections with **real claims** from
seeded students, because writing `seatsBooked` by hand is undone by the reconciler on its next sweep.

## The result

| Case | V0 — naive | V1 — transactional |
|---|---|---|
| 300 students, **1 seat** | **54 winners** | **1 winner** |
| 300 students, **50 seats** | **298 booked** (6× capacity) | **50 booked** |
| 500 students burst, 30 seats | **367 booked** (12× capacity) | **30 booked** |
| 50 replays of one idempotency key | 1 row, `seatsBooked` = 50 | 1 row, `seatsBooked` = 1 |

## What correctness costs

Same 500-student burst, V1, fresh seed:

| Section state | p50 | p95 | p99 |
|---|---|---|---|
| **Full** (1 seat, 499 rejected) | 62 ms | 562 ms | **604 ms** |
| **Scarce** (30 seats, 470 contended) | 62 ms | 12 300 ms | **12 310 ms** |

The expensive case is not the sold-out section — it is the section *with a couple of seats left*.
There, 30 transactions commit while 470 contenders collide on the same document, every
`WriteConflict` becomes a `TransientTransactionError`, and the driver replays the whole transaction
body. The 1-seat case is 20× cheaper because 499 requests fail on a cheap snapshot read instead.

That 20× gap is the project. V1b and V2 exist to close it without giving up zero oversell — V1b by
asking a single document one question atomically
([ADR-0002](docs/adr/0002-transaction-vs-atomic-guard.md)), V2 by admitting claims through a Redis
budget and reconciling the ledger behind them.

Same 500 students, same section, offered at a fixed 100 claims/s so every request is served:

| Section | V1 p50 | V1 p99 | V1b p50 | V1b p99 |
|---|---|---|---|---|
| 30 seats, 470 contended | 133.5 ms | **13 466 ms** | 91.2 ms | **125 ms** |

## The campaign, 2026-11-11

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
`summary.json`, gitignored on purpose. `pnpm --filter @seatlock/api campaign` regenerates it; the
method is in [`docs/report/campaign.md`](docs/report/campaign.md).

**Crash and outage.** None of the above is worth much if a process dying breaks the invariant, so
three faults are tested rather than argued:

- **Killed between the guard and the insert** — V1b's one accepted leak; the reconciler repairs it
  in **3.2 s** (bound 10 s) from boot or its 30 s sweep. The sweep's quiet-window guard is also what
  stopped the ramp from overselling 71 seats ([ADR-0003](docs/adr/0003-reconciler-repair-window.md),
  [report](docs/report/ramp-oversell.md)).
- **Killed after the row commits, before the response** — a retry returns the original registration,
  not a second one.
- **Redis stopped mid-flight** — V2a sells exactly capacity and stays up inside it; V2b sheds every
  claim with `503` and writes nothing. Both recover ([report](docs/report/chaos-2-and-3.md)).

## How it is proven

The invariant suite is version-agnostic: it reads `SEAT_STRATEGY`, boots the real app against a real
MongoDB replica set and Redis, fires *K* simultaneous claims from *K* distinct students, then reads
the truth back from the database.

```bash
SEAT_STRATEGY=v1 pnpm test:invariants   # green: 1 winner, 50 of 300, one row per key
pnpm test:invariants                    # red: SEAT_STRATEGY defaults to v0, the control
```

It asserts, every time: `active registrations ≤ capacity`; exactly one winner for 1 seat × 300
students; exactly 50 for 50 seats × 300; one row per idempotency key replayed 50 times; every
response `201` or `409` with no `5xx` and no dropped connections; and the denormalised `seatsBooked`
equal to the real row count.

The same file went red on V0 and green on V1–V2b **without a single assertion being edited**. A gate
you can make green by editing the test is not a gate.

## The interface

The front-end is not a form around a `POST`. It is the instrument a student uses while the clock
runs, built to make state legible rather than decorative.

- **Catalogue grouped by course** — five sections of `CS201` are one choice with five times, not five
  unrelated rows. Each band carries an aggregate seat meter; each row carries its own.
- **Seats are occupancy, not emptiness** — the meter fills as the section fills, and turns amber then
  red on the same thresholds the claim path uses.
- **Clash detection from real times** — `schedule.days` / `start` / `end` become intervals; a
  conflicting row names the course it collides with and its claim button is disabled.
- **Preview before commit** — hovering a row, or moving with `j` / `k`, draws that section dashed on
  the week grid; amber means it would clash. `Enter` claims, `/` focuses search.
- **Claim per section, no cart** — a failed claim keeps its idempotency key and can be retried
  without risking a second booking.
- **Honest liveness** — seat counts poll every 5 s and the toolbar says how old the data is; a
  background tab does not poll at all, so the observer is not load on the system being measured.
- **`/status` is admin-only** — signed out gets a login; signed in without the role gets `404`, not
  "forbidden", and the nav link is not rendered at all.

22 Playwright tests cover the desk and phone layouts, the status gate from both sides, the
timetable's arrow keys, and the theme surviving a reload.

## Architecture

```mermaid
flowchart LR
  K6["k6<br/>herd / baseline"] --> API["NestJS API<br/>SEAT_STRATEGY"]
  WEB["Next.js web"] --> API
  API -->|"V0: read-check-write<br/>V1: transaction"| MONGO[("MongoDB<br/>replica set")]
  API -.->|"V2: Lua admission gate"| REDIS[("Redis")]
  API --> MET["/metrics"]
```

MongoDB is the source of truth in every version ([ADR-0001](docs/adr/0001-source-of-truth.md)).
Redis is an admission budget, never a ledger — which is why the reconciler can always rebuild it.

| Version | Strategy | Measured outcome |
|---|---|---|
| **V0** | read → check → write | oversells: 367 registrations on 30 seats |
| **V1** | multi-doc transaction, snapshot + majority | 0 oversell; p99 12.3 s on hot sections |
| **V1b** | single-doc `$expr` guard + compensation | 0 oversell; p99 125 ms where V1 took 13.5 s |
| **V2** | Redis Lua `DECR`-with-floor + reconciler | 0 oversell; p99 2.8 s ramp, 12 ms soak |
| **V2a / V2b** | V2 with `SEAT_FAIL_MODE=open` / `closed` | throughput degrades / claims shed — both stay correct |

Components and sequence diagrams: [`docs/architecture.md`](docs/architecture.md).

## Run it locally

Node 22+, pnpm, Docker, and [k6](https://k6.io) for the load profiles.

```bash
pnpm install
pnpm infra:up                        # MongoDB replica set + Redis
pnpm health                          # asserts RS primary, a real transaction, and the Lua floor
pnpm seed                            # 10k students, 41 courses, 201 sections — deterministic
pnpm dev                             # web :3000 + api :3001, both watching
```

`pnpm seed` prints the ids the race workloads need (`race section` has capacity 1). It drops every
collection, so it is one-time setup and never runs between campaign arms.

The strategy is selected per deployment, so the same workload replays against every version:

```bash
SEAT_STRATEGY=v1 pnpm dev             # bash
$env:SEAT_STRATEGY='v1'; pnpm dev     # PowerShell
```

`pnpm dev` runs **V0** unless told otherwise — the control arm is the default, because that is the
arm the invariant suite expects to fail.

```bash
# 500 distinct students, one section, all firing at t=0
SECTION_ID=<id> STUDENTS=500 k6 run load/k6/herd.js

# 100 VUs for 3 minutes, 80/20 hot-section skew
VUS=100 DURATION=3m k6 run load/k6/baseline.js

# the whole matrix (V0 → V2b × full/scarce/burst), reads Mongo back after each arm
pnpm --filter @seatlock/api campaign
```

A run that cannot satisfy its own contract — wrong strategy, a shed rate above the cap, a missing
token — is printed as `INVALID` rather than averaged in.

## Repo layout

```
apps/api          NestJS 10 · auth, catalogue, four claim strategies, reconciler, /metrics, chaos flags
apps/web          Next.js 15 · catalogue, week grid, section page, claim flow, admin-only /status
packages/shared   zod contracts + types shared by both
infra/            docker-compose: MongoDB replica set (rs0) + Redis 7
load/k6           herd.js (exactly-one-winner / fill) · baseline.js (sustained load) · lib/burst.js
scripts/          health.mjs — the infra spike gate
docs/             PLAN.md (the authoritative plan), architecture, ADRs, gate reports, evidence
```

## Docs

| | |
|---|---|
| [`docs/PLAN.md`](docs/PLAN.md) | the 4-week plan — scope, gates, what was cut and why |
| [`docs/architecture.md`](docs/architecture.md) | components, request path, measurement loop |
| [`docs/deploy.md`](docs/deploy.md) | the free-tier deployment runbook, click by click |
| [`docs/report/`](docs/report/) | gate reports: V0, V1, V1b, reconciler + chaos #1, chaos #2–#3, ramp, campaign |
| [`docs/report/evidence/`](docs/report/evidence/) | raw k6 summaries and failing-test captures |
| [`docs/adr/`](docs/adr/) | architecture decision records |

Every claim in those reports is backed by an artifact in `docs/report/evidence/`. The threats to
validity — single host, synthetic data, one MongoDB node — are written down rather than omitted.

## Not built

OpenAPI 3.1, CI, and the campaign report with figures. Cut by `docs/PLAN.md` §11: the elective
lottery (BullMQ), the waiting room, and add/drop.

## Stack

Next.js 15 · NestJS 10 · MongoDB 7 (single-node replica set — transactions need it) · Redis 7 · k6 ·
pnpm workspace · TypeScript.

## License

None chosen — treat the code as all rights reserved until one is added.
