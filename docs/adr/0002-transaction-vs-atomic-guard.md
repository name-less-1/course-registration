# ADR-0002: Keep the transaction as the reference; ship the atomic guard as V1b

- **Status:** Accepted
- **Date:** 2026-11-03
- **Deciders:** solo project
- **Related:** [ADR-0001](0001-source-of-truth.md), [`v1-gate.md`](../report/v1-gate.md), PLAN §5

## Context

V1 is correct and it is expensive, and the gate measured exactly how expensive:

| Workload (500 students, one section, t=0) | p99 |
|---|---|
| 1 seat, 499 rejected | 604 ms |
| 30 seats, 470 contended | **12 310 ms** |

The cause is structural, not a tuning problem. Every claim starts a transaction that
reads the section document. When thirty of them commit, the remaining 470 hit
`WriteConflict` on that same document; the driver surfaces it as `TransientTransactionError`
and **replays the whole transaction body**, read included. Offered load * 1
contended document = retry storm. The in-process suite shows it independently: the
1-seat case finishes in 1.7 s, the 50-seat fill takes 17.0 s.

So the question for V1b is not "can we make transactions faster" — it is "does this
decision need to be a transaction at all".

## The three candidate shapes

| | Decision point | Atomic? | Failure mode |
|---|---|---|---|
| **V1** transaction | snapshot read, then guarded `$inc` + insert inside one transaction | yes, across both collections | retry storm on a hot document; p99 12.3 s |
| **V1b** atomic guard | one `findOneAndUpdate` whose query *and* update are the guard, then insert, compensate on failure | yes, per document | crash between guard and insert **leaks a seat** until reconciliation |
| **V2** Redis gate | Lua `DECR`-with-floor admits, Mongo commits | yes in Redis, eventually consistent in Mongo | drift after crash until reconciliation |

All three share the invariant from ADR-0001: `registrations` is the truth,
`seatsBooked` is a cache. What differs is *where the decision is made* and *how wrong
the cache can get, in which direction*.

## Decision

1. **V1 stays the correctness reference.** It is the version whose argument does not
   depend on a repair loop, and every later version is measured against it.
2. **V1b is implemented as the single-document atomic guard**, because the capacity
   decision genuinely lives in one document. `$expr` moves the guard into the update
   predicate, so the check and the increment are one atomic write and there is no
   snapshot to go stale, no second write to order, and no transaction to replay.
3. **Compensation is mandatory and must be exhaustive** on every path where the guard
   succeeded and the insert did not: duplicate key, validation failure, driver error,
   and any throw after the increment.
4. **A crash between the guard and the insert is accepted as a leak, not as
   corruption** — and it is repaired by the reconciler, which rebuilds
   `seatsBooked` from `countDocuments({ sectionId, status: "active" })` under a
   per-section lock.
5. **V2 layers the Redis admission gate in front of V1b.** Redis decides who *gets to
   try*; V1b still decides who *wins*. Redis is never the authority on whether a seat
   exists.

## Why the leak is acceptable (and the direction that would not be)

The guard can only ever fail **closed**:

- Counter **too high** (leak): we under-admit. A student sees "no seats" on a section
  that has one. Bounded by the reconcile interval T, visible as `reconcile_drift`.
- Counter **too low**: we would admit a student onto a full section. That is oversell,
  and it is never permitted.

Every failure mode of V1b — double increment, missed compensation, crash mid-request,
lost Redis keys in V2 — pushes the counter up, not down. The only operation that
pushes it down is the compensating decrement, and that path is guarded by the unique
`(studentId, sectionId)` index: an insert that failed cannot also have created a row.
That asymmetry is why the shape is defensible for a registration system and would be
wrong for a ledger.

The cost is honest and stated in the UI-facing contract: **"no oversell at commit;
seat availability may lag reality by at most T."**

## Consequences

- **Availability readings are pessimistic, never optimistic.** `available` is derived
  from the counter, so during a leak window a section can read as full while it has a
  seat. Acceptable; the inverse is not.
- **The reconciler becomes load-bearing.** It moves from "nice to have" (Week 3
  checklist) to a prerequisite for calling V1b shippable. Its drift metric is part of
  the gate, not a dashboard nicety.
- **The invariant suite does not change.** V1b must pass the same file that V0 fails:
  `active <= capacity`, exactly-one-winner, exact fill, idempotent replay, no `5xx`,
  and `seatsBooked == active` at rest — the last one holds because no crash occurs
  inside a request in that suite.
- **A crash test is now required, not optional.** Chaos #1 (kill between guard and
  insert) is the only evidence that the leak is bounded and repairable, so it is part
  of the V1b gate rather than Week 3 garnish.
- **V1 is not deleted and not "optimised".** It remains the version that survives a
  crash without help, which makes it the reference the other two are argued against.

## Alternatives rejected

- **Tune V1 (backoff, jitter, retry limits).** Masks the cost without changing it: the
  retry storm is the transaction re-reading a document 470 contenders are writing.
  Any tuning that hides it also hides the reason V1b exists.
- **Retry on `WriteConflict` at the application layer instead of the driver.** Same
  work, one more place to get it wrong.
- **`findOneAndUpdate` with `$inc` but no `$expr` guard.** That is V0 with fewer
  round-trips: the increment always succeeds, so the counter never blocks anyone.
- **A `pending` registration row as a two-phase commit.** Adds a state machine and a
  garbage collector to avoid a leak the reconciler already handles. This is what the
  Redis budget in V2 approximates, at a fraction of the bookkeeping.

## What would change this decision

- If V1b's p99 on the 30-seat fill is **not** materially below V1's 12.3 s, the guard
  is not buying what it was chosen for — V1 would be the honest default and V1b a
  documented alternative.
- If chaos testing shows leak windows that reconciliation does not close within the
  gate's bound (target: < 10 s), the shape is not safe enough to ship and V1 becomes
  the default deployment again.
- If a future requirement makes cross-document invariants necessary (e.g. term-level
  credit caps enforced at commit), the transaction returns for that decision, and the
  guard stays for the seat count.
