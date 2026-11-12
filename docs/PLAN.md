# SeatLock

**A high-concurrency course-registration platform, built four ways and measured.**

> P14 — Course Registration & Elective Allocation · Track J (Next.js + NestJS + MongoDB + Redis)
> Solo · ~4 weeks · JavaScript/TypeScript
> Status: **implementation → measurement** (2026-11-09). V0, V1, V1b and V2a/V2b are built and green
> on the invariant suite, V2 in both fail modes. The reconciler and chaos #1 are done and the
> front-end is built. The open work is the campaign re-run, V2a-vs-V2b under a Redis fault, chaos
> #2/#3, and the written report — see §10 Week 4 and the checklist in
> [README.md](../README.md#what-is-left).

> **This file is the authoritative plan.** It used to be the repo's `README.md`; the
> GitHub-facing overview now lives at the repo root. Code comments and ADRs that say
> "PLAN §N" mean a section of this document.

---

## Contents

1. [The project](#1-the-project)
2. [Success criteria](#2-success-criteria)
3. [Architecture](#3-architecture)
4. [Data model](#4-data-model)
5. [The version ladder](#5-the-version-ladder)
6. [The reconciler](#6-the-reconciler)
7. [Experiments](#7-experiments)
8. [Chaos engineering](#8-chaos-engineering)
9. [Fair elective allocation](#9-fair-elective-allocation)
10. [Week-by-week plan](#10-week-by-week-plan)
11. [Scope cuts](#11-scope-cuts)
12. [Deliverables](#12-deliverables)
13. [Resume framing](#13-resume-framing)
14. [Risks](#14-risks)
15. [Open decisions](#15-open-decisions)
16. [Appendix](#16-appendix)

---

## 1. The project

### 1.1 The problem

Course registration is the most visible IT failure a university has each year. Registration opens, tens
of thousands of students hit the system in the same ten minutes, and the system either falls over or
silently oversells seats. First-come-first-served rewards whoever has the fastest connection, and
over-subscribed electives get resolved by informal appeals.

### 1.2 The goal

Build the registration window as a **correct, measurable, high-concurrency system**:

- real-time seat availability,
- eligibility checked before the window opens,
- an **atomic seat claim** that can never oversell,
- a **fair allocation** for over-subscribed electives,
- waitlists, add/drop, and an audit trail.

The engineering point is not the CRUD. It is **the seat claim under contention** — and proving it works.

### 1.3 Why P14 (and why not P20)

P20 (lab/resource booking) shares the same concurrency core, but P14 adds the **fair elective
allocation** — a separate algorithmic problem (matching/lottery) that upgrades the story from
"booking" to "allocation." P14 is also the higher-value project (Val 9, Scal 8, Dep 8).

P14 is listed as **Enterprise (1,900–2,600 hrs)**. That is a full product, not a solo month. The course
explicitly permits **Pattern C**: scope the hard core as a prototype and evaluate it. That is exactly
what this project does — the hard core, done properly, with measurements.

### 1.4 What "done" means here

A deployed system where:

- 500 concurrent requests for 1 seat produce **exactly one** success;
- 200 seats and 1,000 concurrent attempts produce **exactly 200** successes and 800 conflicts;
- a crash between the Redis claim and the Mongo commit **converges** after restart;
- the whole thing has **three versions with three sets of numbers** and a bottleneck analysis.

### 1.5 Non-goals

Not building this month: degree-audit/prerequisite engine, full curriculum rules, advisor approvals,
fee payment, email/SMS, multi-campus tenancy, mobile app, admin CMS, SSO integration beyond a mock.
They are listed as future work. Scope is the enemy.

---

## 2. Success criteria

### 2.1 Course Definition of Done (from the CES)

- [x] TypeScript on client and server
- [x] Next.js (App Router) + NestJS + MongoDB (replica set) + Redis
- [ ] REST API documented with OpenAPI 3.1, versioned at `/api/v1`. _(versioned; no spec generated
  yet — routes are the source of truth)_
- [x] Validation on every endpoint (Zod) — including a `ZodExceptionFilter` so a bad body is a `400`,
  not a `500` from a second, uncaught `ZodError` class
- [x] JWT access + refresh, httpOnly cookies; RBAC enforced server-side
- [ ] Tests: unit + integration; CI green. _(partial: API unit + e2e, version-agnostic invariant
  suite, 16 Playwright tests; no CI workflow yet)_
- [ ] Dockerised; one-command local run; deployed URL. _(partial: infra is compose, `pnpm dev` is the
  one command; api/web run on the host, nothing deployed)_
- [x] README + architecture diagram + ADRs

### 2.2 Personal Definition of Done

- [x] V0, V1, V1b, V2 implemented (V2 is one implementation with a `SEAT_FAIL_MODE=open|closed`
  knob, measured as V2a and V2b)
- [x] Five invariants proven by tests (see §4.3). _(strategy-parametrised, with recorded green runs
  for V1, V1b, V2a and V2b)_
- [ ] k6 campaign run on a separate generator; results recorded. _(partial: campaign and harness
  work; re-run on the current dataset still outstanding, and generator is the same host)_
- [ ] Two chaos tests pass. _(partial: chaos #1 green — 3.2 s repair, zero oversell)_
- [ ] Report with 3+ graphs and a bottleneck analysis
- [ ] 5-minute demo video

### 2.3 The one-sentence story

> "I implemented the same seat claim four ways and measured where each one breaks."

That sentence is the project. Everything below serves it.

---

## 3. Architecture

### 3.1 Components

```
                    ┌──────────────────────────────┐
   Browser  ───────►│  Next.js (App Router)        │
   (student /       │  catalogue · cart · waitlist │
    registrar)      │  live seats (SSE)            │
                    └──────────────┬───────────────┘
                                   │ HTTPS / SSE
                    ┌──────────────▼───────────────┐
                    │  NestJS API                  │
                    │  auth · eligibility · claims │
                    │  OpenAPI · metrics · logs    │
                    └───┬───────────────┬──────────┘
                        │               │
              ┌─────────▼──────┐   ┌────▼─────────────┐
              │  Redis 7       │   │  MongoDB 7 (RS)  │
              │  seat budget   │   │  source of truth │
              │  rate limit    │   │  registrations   │
              │  SSE pub/sub   │   │  sections · audit│
              └─────────▲──────┘   └────▲─────────────┘
                        │               │
                    ┌───┴───────────────┴───┐
                    │  BullMQ workers       │
                    │  reconciler · lottery │
                    └───────────────────────┘
```

### 3.2 The request flow (V2)

1. Client `POST /api/v1/registrations` with `{ sectionId, idempotencyKey }` + JWT.
2. API validates the body and the student’s eligibility (cached).
3. API checks the idempotency key. If it exists, return the stored result — **no second claim**.
4. API asks Redis: `claim(seat:{sectionId})` via a Lua script that refuses to go below zero.
   - `0` → return `409` (sold out) or `429` (shed under load). Mongo is never touched.
5. If admitted, commit to Mongo:
   - insert the registration (unique index on `studentId + sectionId` where `status: active`),
   - increment `sections.seatsBooked` with a capacity guard.
6. On commit success → `201`, publish a seat-count event on Redis pub/sub → SSE fans out.
7. On commit failure → `INCR seat:{sectionId}` (compensation) → `409`/`500`.
8. Reconciler restores the budget from Mongo on boot and periodically.

### 3.3 Source of truth

**Mongo is authoritative. Redis is an admission budget, not the counter.**

This distinction is the architecture thesis. It means:

- Redis can be flushed and rebuilt;
- the official number is always derivable from `registrations`;
- the system is correct even when Redis lies, after reconciliation;
- the consistency model is "no oversell at commit, eventual convergence of the budget."

### 3.4 Stack decisions

| Layer | Choice | Why |
|---|---|---|
| Web | Next.js 15 App Router, React, Tailwind, shadcn/ui, TanStack Query | Course requirement; SSE-friendly on a Node server |
| API | NestJS 10, Mongoose | Spec calls NestJS for domain complexity; Mongoose gives `$expr`, sessions, `findOneAndUpdate` control |
| Validation | Zod (shared) + class-validator | Shared schemas between web and API |
| Auth | JWT access + refresh, httpOnly cookies, RBAC | CES baseline; TOTP MFA for admin as a stretch |
| DB | MongoDB 7, replica set | Transactions require a replica set; single-node RS for dev |
| Cache/gate | Redis 7, Lua scripts | Atomic admission; no read-modify-write |
| Jobs | BullMQ | Reconciler, allocation, notifications |
| Observability | pino + prom-client (`/metrics`) | p50/p95/p99, conflict/retry counters |
| Load | k6 | `constant-arrival-rate`, JSON summaries |
| Deploy | Docker Compose on one VM + Caddy | SSE + long-lived connections + Mongo RS rule out serverless |

> **Do not deploy to Vercel/serverless.** SSE, long-lived connections, and a Mongo replica set all
> want a normal Node process on a VM.

### 3.5 Repo layout

```
seatlock/
├─ apps/
│  ├─ web/                 # Next.js
│  └─ api/                 # NestJS
├─ packages/
│  └─ shared/              # types, zod schemas, constants
├─ infra/
│  ├─ docker-compose.yml
│  ├─ mongo-init/          # rs.initiate()
│  └─ Caddyfile
├─ load/
│  └─ k6/                  # thundering-herd.js, ramp.js, soak.js
├─ scripts/
│  ├─ seed.ts              # 10k students, 200 sections, 80/20 skew
│  ├─ reconcile.ts
│  └─ fault-inject.ts
├─ docs/
│  ├─ adr/                 # 0001-source-of-truth.md, ...
│  └─ report/
└─ README.md
```

---

## 4. Data model

### 4.1 Collections

| Collection | Key fields |
|---|---|
| `users` | `_id`, `email`, `passwordHash`, `role` (`student`/`registrar`/`admin`), `studentId?` |
| `terms` | `_id`, `name`, `registrationOpensAt`, `registrationClosesAt` |
| `courses` | `_id`, `code`, `title`, `credits`, `department` |
| `sections` | `_id`, `courseId`, `termId`, `instructor`, `schedule`, `capacity`, `seatsBooked` |
| `registrations` | `_id`, `studentId`, `sectionId`, `termId`, `status` (`active`/`dropped`/`waitlisted`), `idempotencyKey`, timestamps |
| `preferences` | `_id`, `studentId`, `termId`, `rankedSectionIds`, `priorityTier`, `submittedAt` |
| `auditLog` | `_id`, `actorId`, `action`, `entity`, `before`, `after`, `at` |

### 4.2 Indexes

```js
// one active registration per (student, section); dropped rows don't block re-registration
db.registrations.createIndex(
  { studentId: 1, sectionId: 1 },
  { unique: true, partialFilterExpression: { status: "active" } }
);

// idempotency: retries return the same result
db.registrations.createIndex({ idempotencyKey: 1 }, { unique: true });

// fast occupancy counts / reconcile
db.registrations.createIndex({ sectionId: 1, status: 1 });

// catalogue lookups
db.sections.createIndex({ termId: 1, courseId: 1 });

// one preference sheet per student per term
db.preferences.createIndex({ studentId: 1, termId: 1 }, { unique: true });
```

### 4.3 Invariants

These are the test suite. They go in the design doc in week 1.

| Invariant | Statement | Test |
|---|---|---|
| **Safety** | `active(s) ≤ capacity(s)` at all times | 1,000 users, 200 seats → exactly 200 × `200`, 800 × `409` |
| **Liveness** | After settling, `available = capacity − active` | Reconciler rebuilds Redis from Mongo |
| **Idempotency** | Same key → at most one registration, same response | Fire one key 50× → 1 row |
| **Exactly-one-winner** | 1 seat, K concurrent → exactly 1 success | 500 VUs, 1 seat |
| **Convergence** | After crash, drift → 0 within T seconds | Chaos #1 |

> The headline test is **exactly-one-winner**. Build it in week 1 and run it against every version.

---

## 5. The version ladder

Each version is a **hypothesis**, not just "a better build." The report compares them on the same
workload, same hardware, same seed.

| Version | Strategy | Hypothesis | Expected failure | Proves |
|---|---|---|---|---|
| **V0** | Read → check → write | "This oversells" | Over-capacity rows under contention | The bug exists; latency floor |
| **V1** | Mongo multi-doc transaction: guard + `$inc` + insert | "Correct, but contention-bound" | `WriteConflict` retry storm; p99 explodes on hot sections | Correctness baseline |
| **V1b** | Single-doc atomic guard (`$expr` + `$inc`), then insert, compensate on failure | "Faster than V1, but leaky" | Crash between decrement and insert leaks a seat until reconciled | The trade-off most production systems make |
| **V2** | Redis Lua `DECR`-with-floor admission budget + Mongo commit + compensation + reconciler | "High throughput, eventually consistent" | Drift after crash; reconciler races in-flight claims | The scale answer |
| **V2.5** *(stretch)* | Redis reservation with TTL; worker commits asynchronously | "Decouples hot path from Mongo" | Expiry/commit races; more moving parts | Only if week 3 ends early |

### V0 — naive (control)

```ts
const s = await sections.findById(sectionId);
if (s.seatsBooked >= s.capacity) throw new Conflict();
await sections.updateOne({ _id: sectionId }, { $inc: { seatsBooked: 1 } });
await registrations.insertOne({ studentId, sectionId, status: "active" });
```

Purpose: prove the bug. Expect oversell at even modest concurrency. Record the latency floor.

### V1 — transactional (correct, contended)

```ts
await session.withTransaction(async () => {
  const s = await sections.findOne({ _id: sectionId }, { session });
  if (s.seatsBooked >= s.capacity) throw new Conflict();
  await sections.updateOne({ _id: sectionId }, { $inc: { seatsBooked: 1 } }, { session });
  await registrations.insertOne({ studentId, sectionId, status: "active", idempotencyKey }, { session });
});
```

Expected: zero oversell, but read-then-write on one hot document causes `WriteConflict`s and driver
retries. Throughput collapses; p99 spikes. **That is the finding, not a bug.**

Document `readConcern: "snapshot"` and `writeConcern: "majority"` — and what they cost.

### V1b — atomic guard + compensation (fast, fiddly)

```ts
const res = await sections.findOneAndUpdate(
  { _id: sectionId, $expr: { $lt: ["$seatsBooked", "$capacity"] } },
  { $inc: { seatsBooked: 1 } },
  { returnDocument: "after" }
);
if (!res) throw new Conflict();
try {
  await registrations.insertOne({ studentId, sectionId, status: "active", idempotencyKey });
} catch (e) {
  await sections.updateOne({ _id: sectionId }, { $inc: { seatsBooked: -1 } }); // compensate
  throw e;
}
```

Expected: faster than V1, no transaction. But a crash between the decrement and the insert **leaks a
seat** until reconciliation. Also: the unique index catches duplicate (student, section) — compensate
on `E11000`.

### V2 — Redis admission gate (fast, eventually consistent)

Lua (atomic, never negative):

```lua
-- KEYS[1] = seat:{sectionId}
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
if v <= 0 then return 0 end
redis.call('DECR', KEYS[1])
return 1
```

Flow:

```ts
const admitted = await redis.eval(LUA_DECR_FLOOR, 1, `seat:${sectionId}`);
if (!admitted) return conflictOrShed();       // Mongo untouched
try {
  await commitRegistration({ studentId, sectionId, idempotencyKey }); // V1b or V1
  return created();
} catch (e) {
  await redis.incr(`seat:${sectionId}`);       // compensate
  throw e;
}
```

Expected: high admitted throughput, early rejection, and **convergence** after crashes. The failure
mode moves from Mongo write conflicts to Redis throughput / event loop / network.

### V2.5 — reservation + async commit (stretch only)

Redis holds a short-lived reservation (`SET seat:{id} <token> NX PX 5000`), a worker commits to Mongo,
expiry returns the seat. More moving parts; **do not start unless week 3 is done by Wednesday.**

---

## 6. The reconciler

This is where most student projects hand-wave. The rules:

1. **Mongo is authoritative.** Recompute from `registrations`, never trust Redis.
2. On boot: rebuild every `seat:{sectionId}` from `capacity − count(active)`.
3. Periodically (every 30s): recompute; log drift; repair.
4. **Do not race in-flight claims.** Take a per-section lock (or pause admissions for that section)
   while repairing:
   ```ts
   await withLock(`reconcile:${sectionId}`, async () => {
     const active = await registrations.countDocuments({ sectionId, status: "active" });
     await redis.set(`seat:${sectionId}`, Math.max(0, capacity - active));
   });
   ```
5. **Compensation is best-effort.** If the process dies between `DECR` and commit, the reconciler
   fixes it on restart. State the guarantee: *"converges within T seconds after the last in-flight
   request settles."*
6. Emit metrics: `reconcile_drift`, `reconcile_duration_seconds`, `reconcile_repairs_total`.

---

## 7. Experiments

### 7.1 Workload

Uniform load hides the bug. Model reality:

- **10,000 students, 200 sections**, capacities 20–120.
- **80% of requests hit 5% of sections** (hot skew); 20% uniform as a control.
- Same seed, same dataset, same hardware for every version.

### 7.2 Load profiles

| Profile | Shape | Purpose |
|---|---|---|
| Smoke | 10 VUs, 1 min | sanity |
| Baseline | 100 VUs, 3 min | V0/V1 comparison |
| Thundering herd | 500 VUs, 1 seat | exactly-one-winner |
| Ramp | 100 → 500 → 1,000 → 2,000 RPS | throughput curve |
| Soak | 500 RPS, 10 min | leaks, drift, memory |

Use `constant-arrival-rate` — **not** VU count — and report **offered vs admitted RPS**.

### 7.3 Metrics

| Metric | Why |
|---|---|
| Admitted RPS | real throughput |
| Offered RPS | demand |
| p50/p95/p99 latency | tail behaviour |
| Error taxonomy (`409` / `429` / `500`) | don’t lump them |
| Oversell count | must be 0 for V1+ |
| `WriteConflict` / retry rate | V1 bottleneck |
| Redis ops/sec | V2 bottleneck |
| API / Mongo / Redis CPU | where the bottleneck moved |
| Convergence time | chaos result |

### 7.4 Harness

- k6 on a **separate VM**; document its specs.
- `handleSummary` → JSON; keep raw runs in `load/results/`.
- One command per profile; one command for the whole campaign.

### 7.5 Report shape

1. Problem + why it’s hard.
2. Design + invariants.
3. V0/V1/V1b/V2 implementations.
4. Workload and methodology.
5. Results: throughput vs offered load; p99 vs load; oversell by version.
6. Bottleneck analysis: *where did it move?*
7. Threats to validity (generator limits, synthetic data, single RS node).
8. What I’d do next (sharded counters, reservation workers, Postgres exclusion constraints).

---

## 8. Chaos engineering

Use a **fault-injection flag** (`FAIL_AFTER_REDIS_DECR=1`) — reproducible beats dramatic.

| Fault | Point | Expected |
|---|---|---|
| Kill after Redis `DECR`, before Mongo commit | API | Seat returned by reconciler; zero oversell |
| Kill after Mongo commit, before response | API | Retry with same idempotency key → `200`, one row |
| Redis restart | Infra | Reconciler rebuilds counters from Mongo |
| Duplicate storm | Client | Unique index + idempotency → one registration |
| Mongo primary stepdown | Infra (3-node) | Driver retries; transient `500`s; zero oversell |

Each test has an assertion and a recorded log. A chaos test that doesn’t assert is a demo.

---

## 9. Fair elective allocation

P14’s differentiator. **This is a batch problem, not the hot path.**

- Preference window: students rank electives.
- Snapshot preferences at close.
- BullMQ job runs the allocator on the snapshot.
- **Default: priority-weighted lottery** — tier by priority (e.g., final-year, then CGPA band),
  random within tier, fill capacity, waitlist the remainder. Store the RNG seed and an audit record
  for every decision.
- **Stretch: deferred acceptance** (student-proposing Gale–Shapley with section capacities). Stable,
  explainable, 2–3 days. Only if the concurrency core is done and measured.

Why it matters: it turns “booking” into “allocation,” gives you a DSA talking point, and is
defensible to a registrar. Keep it out of the critical path.

---

## 10. Week-by-week plan

> Assumes a ~4-week runway. Shift dates if your deadline differs.

### Week 1 — Nov 2–8 · skeleton, V0, harness

- [x] 1-day spike: Mongo RS + transactions + Redis Lua + k6 all working end-to-end.
- [ ] Compose: `mongo` (RS), `redis`, `api`, `web`.
  _mongo + redis are in `infra/docker-compose.yml`; `api`/`web` run on the host — a
  containerised API needs the RS re-initiated with reachable hostnames (docs/architecture.md)._
- [x] NestJS scaffold, Next.js scaffold, shared types.
- [x] Auth (JWT + RBAC) and catalogue CRUD.
- [x] Seed script: 10k students, 200 sections, 80/20 skew.
- [x] **V0** naive registration.
- [x] k6 harness + invariant tests.
- [x] Baseline metrics + architecture diagram + ADR-0001 (source of truth).

**Gate:** V0 **oversells** at 100 VUs. Bug proven; baseline recorded.

> **Result (2026-11-02):** passed — 54 winners on a 1-seat section, 367 registrations on a
> 30-seat section. Evidence and methodology: [`docs/report/v0-gate.md`](docs/report/v0-gate.md).

### Week 2 — Nov 9–15 · V1 + correctness

- [x] **V1** transactional commit.
- [x] Partial unique index + idempotency key.
- [ ] Eligibility pre-check (cached).
- [x] Exactly-one-winner test; fill test.
- [ ] Error taxonomy + metrics. _(partial: `11000 → 409`, created/conflict/error counters)_
- [x] ADR-0002 (transaction vs atomic guard).

**Gate:** 1 seat / 500 concurrent → exactly 1 success, 0 oversell. **Go/no-go.**

> **Result (2026-11-02):** **go** — 1 winner on a 1-seat section, 30/30 on a 30-seat section,
> zero oversell verified in Mongo, invariants green without editing an assertion. Cost: p99
> 12.3 s on the contended fill (WriteConflict retry storm). Evidence: [`docs/report/v1-gate.md`](docs/report/v1-gate.md).

**V1b also landed early (2026-11-03),** since V1's cost made the atomic guard the obvious next
question: single-document `$expr` guard + compensating decrement, no transaction. Same invariants
green, zero oversell in Mongo, and on a fixed-rate 500-student fill p99 drops from 13 465.9 ms to
125.1 ms. Crash-consistency is *not* proven until the reconciler exists. Decision and trade-off:
[`docs/adr/0002-transaction-vs-atomic-guard.md`](adr/0002-transaction-vs-atomic-guard.md);
evidence: [`docs/report/v1b-gate.md`](report/v1b-gate.md).

### Week 3 — Nov 16–22 · V2 + convergence

- [x] **V2** Redis Lua gate + compensation. One implementation, `SEAT_FAIL_MODE=open|closed` —
  published as V2a (fail-open) and V2b (fail-closed).
- [x] Reconciler + metrics. _(the lock in §6 was replaced: a quiet window plus a CAS on
  `(seatsBooked, updatedAt)` for decrements, unconditional for increments — a lock held only by the
  reconciler cannot see a claim's in-flight gap. See ADR-0003.)_ **Amended 2026-11-11:** the ramp
  profile proved the quiet window is a time proxy, not a guard — it oversold 71 seats on V1b once
  latency passed the window. The sweep now also declines any section that has not been still since
  it took its count (in-flight gauge + completion counter). See the ADR-0003 amendment and
  [`docs/report/ramp-oversell.md`](report/ramp-oversell.md).
- [ ] SSE live seat stream (Node runtime). _(not built: 5 s polling with an explicit "updated Ns
  ago" is the shipped behaviour; the SSE path buys liveness at the cost of a long-lived connection
  per student, which is the wrong trade for a page whose numbers are already stale by the time they
  render)_
- [x] Chaos #1 (kill between claim and commit).
- [x] Benchmark V0 vs V1 vs V2 — campaign 2026-11-11, 18 arms on one dataset: zero oversell on every
  correct arm, V2a p99 **2.8 s** on the 2 000 claims/s ramp against V1b's 6.0 s and V1's 60 s client
  cap. Artifact: `load/results/campaign-2026-11-11T06-08-19-080Z/`.
- [ ] *(Waiting room only if ahead.)* — cut, per §11.

**Gate:** 0 oversell at 1,000 concurrent; convergence < 10 s; admitted RPS > V1.

> **Result (2026-11-11):** convergence **3.2 s** against the 10 s bound, zero oversell before and
> after the repair, both fail modes gated on a capacity-1 budget corrupted to 1000 (1 created, 49
> conflicts), and the campaign's ramp measured admitted throughput above V1 on both V1b and V2a with
> zero oversell. The suite passes on both fail modes: [`v2-open`](report/evidence/v2-open-invariants.txt),
> [`v2-closed`](report/evidence/v2-closed-invariants.txt).

### Week 4 — Nov 23–29 · measure, write, ship

- [x] **V1b** *(optional)* — pulled forward and done 2026-11-03; see Week 2 and ADR-0002.
- [x] Full campaign: 100 → 500 → 1,000 → 2,000 (not 5k on a laptop). _(2026-11-11: herd, baseline,
  ramp and soak across V0/V1/V1b/V2a; the ramp tops out at 2 000 offered/s because that is this
  host's generating limit — `answered_rps` and `dropped_iterations` travel with every ramp row)_
- [x] V2a vs V2b under a Redis outage — the difference between "sheds" and "guesses" is a fault
  test, not a load run: [`chaos #3`](report/chaos-2-and-3.md).
- [x] Chaos #2 (kill after commit, before response), chaos #3. _Chaos #3 also found `/health`
  hanging while Redis was down — ioredis queues commands instead of failing — fixed with a 500 ms
  bound on both probes._
- [x] ADR-0004 — herd connection shaping (warm on a 2 ms stagger, release at one barrier):
  [`docs/adr/0004-measuring-the-herd.md`](adr/0004-measuring-the-herd.md).
- [ ] Report: 3 versions, 3+ graphs, bottleneck analysis. _(next; the artifact the tables and the
  figures are drawn from is complete)_
- [ ] Deploy + 5-minute demo video. _(**deferred by decision** — no video is required for this
  submission; deployment is deferred and §12 accepts Compose + a recorded demo. Neither is
  started.)_
- [x] README, OpenAPI, ADRs, CI green. _(README and ADRs current as of 2026-11-12; **OpenAPI and CI
  are still outstanding** — see §12)_

**Gate:** report + live URL + video.

### Buffer — Nov 30–Dec 2

Fix, polish, rehearse the demo. **No new features.**

---

## 11. Scope cuts

Cut in this order if time slips:

1. Waiting-room UI (keep the Redis admission token; drop the screen)
2. Admin analytics beyond one chart
3. Add/drop workflow
4. Eligibility rule engine (hard-code the demo rules)
5. Email/SMS notifications
6. TOTP MFA for admins
7. V2.5 reservation workers
8. V1b (document as an alternative instead)

**Never cut:** invariant tests, exactly-one-winner, reconciler, chaos #1, the load campaign, the report.

---

## 12. Deliverables

- [ ] Deployed URL (or Docker Compose + recorded demo if hosting is constrained) — **deferred by
  decision, 2026-11-11**
- [ ] Source with CI green. _(source is here; no CI workflow yet)_
- [ ] OpenAPI 3.1 spec at `/api/v1`
- [x] Tests: unit + integration + load + chaos. _(chaos #1–#3; invariant suite green on V1/V1b/V2a/V2b;
  the campaign is 18 arms)_
- [ ] `docs/report/` — the write-up with graphs. _(gate reports, the reconciler/chaos reports, the
  campaign methodology and the full artifact exist; the campaign report's results section, figures and
  bottleneck analysis do not)_
- [x] `docs/adr/` — 3–5 decisions. _(0001 source of truth, 0002 transaction vs guard, 0003 repair
  window, 0004 measuring the herd)_
- [ ] 5-minute demo video — **not required for this submission**
- [x] This README, adapted to the repo

**Demo video outline (5 min):** problem 30 s · architecture 60 s · live demo 90 s · load graphs 90 s · chaos 60 s · lessons 30 s.

---

## 13. Resume framing

Lead with systems, not “full-stack app.”

> Designed and benchmarked **four seat-allocation strategies** (naive read-check-write → MongoDB
> transactional → single-document atomic guard → Redis-gated) under an **80/20 hot-section workload**,
> improving admitted throughput from **X → Y req/s** at **p99 Z ms** while holding **oversell at zero**.

> Guaranteed **exactly-once registration** with partial unique indexes, idempotency keys, and a
> Redis→Mongo reconciler; **chaos-tested** crash-between-claim-and-commit with **< 10 s convergence**.

> Implemented a **priority-weighted elective lottery** with an auditable RNG seed for over-subscribed
> sections.

> **Next.js + NestJS + MongoDB replica set + Redis + BullMQ**; JWT/RBAC, SSE live seats, Dockerised
> deploy, k6 campaigns, OpenAPI, CI/CD.

Fill X/Y/Z from the report. Never invent them.

---

## 14. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Time — four versions is a lot | High | Freeze features end of week 2; cut list above |
| Mongo `WriteConflict` storms look like bugs | High | Pre-decide that this is V1’s finding; record retries |
| SSE breaks on serverless | Medium | Deploy to a VM; Node runtime; no Vercel |
| k6 generator saturates before the server | Medium | Separate VM; `constant-arrival-rate`; document specs |
| Reconciler races in-flight claims | Medium | Per-section lock; state the convergence guarantee |
| Single-node Mongo RS is not HA | Certain | Document it; optional 3-node RS as a stretch |
| Fair allocation eats week 4 | Medium | Batch job only; lottery default; DA only if ahead |
| Synthetic data feels fake | Certain | Say so; hot-skew model is the point |

---

## 15. Open decisions

| Decision | Options | Default |
|---|---|---|
| Project label | P14 (chosen) vs P20 fallback | **P14**, confirm eligibility |
| Hosting | Single VM vs local-only demo | Single small VM |
| Auth | Email/password vs mock SSO | Email/password + JWT |
| Allocation | Priority lottery vs deferred acceptance | **Lottery**; DA stretch |
| Waiting room | Build vs cut | Cut unless ahead |
| Mongo topology | Single-node RS vs 3-node RS | Single-node for dev; document |
| Commit strategy for V2 | V1 transaction vs V1b guard | **V1b** for throughput, V1 as baseline |

---

## 16. Appendix

### A. Commands

```sh
# infra
docker compose -f infra/docker-compose.yml up -d
docker exec -it seatlock-mongo mongosh --eval 'rs.initiate()'

# app
pnpm install
pnpm --filter api dev
pnpm --filter web dev

# seed + tests
pnpm seed
pnpm test
pnpm test:e2e

# load
k6 run load/k6/thundering-herd.js
k6 run load/k6/ramp.js

# chaos
FAIL_AFTER_REDIS_DECR=1 pnpm --filter api start
```

### B. Environment

```sh
MONGO_URI=mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0
REDIS_URL=redis://127.0.0.1:6379
JWT_ACCESS_SECRET=...
JWT_REFRESH_SECRET=...
PORT=3001
WEB_ORIGIN=http://localhost:3000
FAIL_AFTER_REDIS_DECR=0
RECONCILE_INTERVAL_MS=30000
```

### C. Metrics to expose

```
registration_attempts_total{result="created|conflict|shed|error"}
registration_duration_seconds{quantile="0.5|0.95|0.99"}
oversell_total
write_conflicts_total
redis_claims_total{result="admitted|rejected"}
reconcile_drift
reconcile_repairs_total
reconcile_duration_seconds
```

### D. Acceptance tests (pseudocode)

```ts
// exactly-one-winner
const results = await Promise.all(
  range(500).map(() => attemptRegister(student(), sectionWithOneSeat()))
);
expect(results.filter(r => r.status === 201)).toHaveLength(1);
expect(await activeCount(section)).toBe(1);

// fill
const results = await Promise.all(
  range(1000).map(() => attemptRegister(student(), sectionWith200Seats()))
);
expect(results.filter(r => r.status === 201)).toHaveLength(200);
expect(await activeCount(section)).toBeLessThanOrEqual(200);

// idempotency
const key = uuid();
const [a, b] = await Promise.all([
  attemptRegister(student, section, key),
  attemptRegister(student, section, key),
]);
expect(a.status).toBe(201);
expect(b.status).toBe(201);
expect(await registrations.countDocuments({ idempotencyKey: key })).toBe(1);
```

---

*Working title. Ship the core, measure it honestly, write it down.*
