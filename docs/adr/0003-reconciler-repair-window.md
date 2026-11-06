# ADR-0003: Repair only quiescent sections, and prove it with a compare-and-set

- **Status:** Accepted
- **Date:** 2026-11-06
- **Deciders:** solo project
- **Related:** [ADR-0001](0001-source-of-truth.md), [ADR-0002](0002-transaction-vs-atomic-guard.md), PLAN §6, PLAN §8

## Context

ADR-0002 accepted one leak in V1b: the atomic guard increments `seatsBooked`, and if the
process dies before the insert, the counter is one higher than the rows. It also made the
reconciler load-bearing rather than optional, and PLAN §6 gives it the shape:

```ts
await withLock(`reconcile:${sectionId}`, async () => {
  const active = await registrations.countDocuments({ sectionId, status: "active" });
  await redis.set(`seat:${sectionId}`, Math.max(0, capacity - active));
});
```

That snippet is not safe as written, and the reason is structural. The claim path writes
twice — increment the counter, insert the row. Between those two writes the section is
**indistinguishable** from one that leaked a seat: the counter counts a seat no row
accounts for. A repair that reads the count in that gap and writes it back reclaims a seat
that a live claim is holding. Then the claim's row lands, `seatsBooked` is one *below* the
truth, and the next claim through the guard can take a seat that does not exist. That is
the forbidden direction: oversell, not under-admission.

`withLock` alone does not fix it, because the claim path does not take that lock. Making
it take it would put a Redis round trip on every V1b claim — the strategy whose entire
argument is that it needs nothing but Mongo — and would make V1b's correctness depend on
Redis, which is V2's contribution, not V1b's.

## Options

| | How repairs and claims are separated | Cost |
|---|---|---|
| **A. Lease on the claim path** | every claim checks `seatlock:reconcile:{id}` | one Redis round trip per V1b claim; Redis becomes a correctness dependency of every strategy |
| **B. Pause admissions per section** | the gate refuses new claims for that section while a repair runs | same, plus a 503 path on V1b; a 1 ms pause per section per interval |
| **C. Time + CAS** | a sweep may only lower a counter that has been untouched for `RECONCILE_QUIESCENCE_MS`, and writes with a compare-and-set on `(seatsBooked, updatedAt)` | no cost on the claim path; a leak waits one quiet window; one residual assumption, stated below |

## Decision

**C, with the boot pass unconditioned.**

1. **Lowering a counter is the only dangerous repair**, so it carries the guards: the
   section must have been untouched for the quiet window, and the write is conditional on
   `(seatsBooked, updatedAt)` still matching what was read. A claim that lands in between
   makes the update match nothing, which is the correct outcome — the section was not
   idle, so this pass had no business repairing it.
2. **Raising a counter is always safe** and goes in unguarded. If `seatsBooked` is ever
   below the count the guard is already too permissive; every extra count makes it
   stricter. The asymmetry from ADR-0002 is what makes this rule short.
3. **Boot does a full rebuild without the quiet window**, and it runs before the HTTP
   server accepts a claim (`Nest` awaits `onApplicationBootstrap` before `listen`
   resolves). The process that just crashed is this process: it has nothing in flight, so
   there is nothing to wait for. This is the path chaos #1 exercises, and it repairs a
   crash in about a second instead of an interval.
4. **The lease stays, for reconcilers.** `SET NX PX` per section, released with a
   compare-and-delete. It does not exclude claims (option A proved too expensive); it
   excludes a second reconciler, whose count would be older than the first one's write.
5. **The gate's budget is derived from the repaired counter**, never from the wire, and
   only under V2. The budget is an admission filter: high is caught by the guard plus
   `close()`, low merely under-admits, so it needs no CAS of its own.

## The guarantee

> The counter and the Redis budget converge to `count(active)` within one interval after
> the last in-flight request settles. A crash is repaired at boot, before traffic is
> served. Drift is only ever in the safe direction — a section may read *fuller* than it
> is, never emptier.

## Residual assumption

A claim's insert must take less than `RECONCILE_QUIESCENCE_MS` (5 s by default; the insert
is one indexed document write). Past that, a live claim looks like a leak and one seat can
be reclaimed early. That is the price of not putting Redis on the V1b hot path, and it is
bounded the other way too: when the delayed row lands, the counter is *low* by one, and
the next sweep's unconditional raise fixes it. If a future deployment needs the assumption
gone, option A is the answer and the price is stated above.

## Consequences

- `RECONCILE_QUIESCENCE_MS` is part of the operational contract, not a tuning knob: it
  must exceed the slowest insert the deployment tolerates.
- A section under sustained load is never repaired by a sweep, by construction. It does
  not need to be: a busy section's drift is closed at boot, and the sweep's job is the
  section nobody is looking at.
- `reconcile_runs_total` exists because a drift gauge of zero is only good news if
  passes are running. PLAN §16 C lists the other three.
- Both crash points are now testable, because the reconciler's tests assert the *shape*
  of the repair rather than only its effect: raise immediately, lower after quiet, never
  over a fresh counter.
