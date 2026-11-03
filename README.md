# SeatLock

**A course-registration service that cannot oversell a seat — and the measurements that prove it.**

Ten thousand students. One 30-seat section. Registration opens at 09:00:00. The system has to
answer *"is there a seat left?"* tens of thousands of times in a few seconds, and it must never
answer *yes* twice for the same seat.

This repo builds that claim path **four different ways** — naive, transactional, atomic-guard, and
Redis-admission — and benchmarks each on the same workload, seed and hardware. Two are done. The
interesting result is already clear: it is not that the correct version is correct, it is **what
correctness costs**.

> Status: Week 2 of 4. V0, V1 and V1b are implemented and measured; V2 and the reconciler are next.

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
| **V2** | Redis Lua `DECR`-with-floor + reconciler | "high throughput, eventually consistent" | *next* |

## Repo layout

```
apps/api          NestJS 10 · auth, catalogue, the seat-claim strategies, /metrics
apps/web          Next.js 15 · scaffold only; the UI lands after V1b
packages/shared   zod contracts + types shared by both
infra/            docker-compose: MongoDB replica set (rs0) + Redis 7
load/k6           herd.js (exactly-one-winner / fill) · baseline.js (sustained load)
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
pnpm --filter @seatlock/api build
cd apps/api && node dist/main.js     # http://localhost:3001/api/v1
```

`pnpm seed` prints the section ids you need for the race workloads (`race section` has capacity 1).

The claim strategy is selected per deployment, so the *same* workload can be replayed against every
version:

```bash
SEAT_STRATEGY=v1 node dist/main.js
```

## Measuring

```bash
# 500 distinct students, one section, all firing at t=0
SECTION_ID=<id> STUDENTS=500 k6 run load/k6/herd.js

# 100 VUs for 3 minutes, 80/20 hot-section skew
VUS=100 DURATION=3m k6 run load/k6/baseline.js
```

Runs write a summary JSON to `load/results/` and print the status mix. Every campaign run starts from
a fresh `pnpm seed` — the catalogue saturates in seconds, and comparing against a run that already
consumed the seats is meaningless.

## Docs

| | |
|---|---|
| [`docs/PLAN.md`](docs/PLAN.md) | the 4-week plan — authoritative for scope and gates |
| [`docs/architecture.md`](docs/architecture.md) | components, request path, measurement loop |
| [`docs/report/v0-gate.md`](docs/report/v0-gate.md) | the oversell, quantified, plus the baseline |
| [`docs/report/v1-gate.md`](docs/report/v1-gate.md) | zero oversell and the price of it |
| [`docs/report/v1b-gate.md`](docs/report/v1b-gate.md) | the same guarantee without the transaction |
| [`docs/report/evidence/`](docs/report/evidence/) | raw k6 summaries and failing-test captures |
| [`docs/adr/`](docs/adr/) | architecture decision records |

Every claim in those reports is backed by an artifact in `docs/report/evidence/`. The threats to
validity — single host, synthetic data, one MongoDB node — are written down rather than omitted.

## Stack

Next.js 15 · NestJS 10 · MongoDB 7 (single-node replica set: transactions need it) · Redis 7 ·
k6 · pnpm workspace · TypeScript · BullMQ for the elective-allocation jobs (Week 3)

## License

None chosen yet — treat the code as all rights reserved until one is added.
