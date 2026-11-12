# ADR-0003: Repair only quiescent sections, and prove it with a compare-and-set

- **Status:** Accepted, **amended 2026-11-11** — the residual assumption below did not survive the ramp profile; see [Amendment](#amendment-2026-11-11-the-quiet-window-is-not-a-guard-under-load).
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

---

## Amendment (2026-11-11): the quiet window is not a guard under load

### What happened

The ramp profile (100 → 500 → 1000 → 2000 claims/s) oversold on every arm — V0 by 24
seats (the control, doing its job), V1 by 1, V1b by 71, V2a by 29 — while `herd`,
`baseline` and `soak` oversold by zero on every arm. Four independent oversell bugs was the
wrong hypothesis; the component they share was the right place to look. In the two arms
where it is provable, `reconcile_repairs_total` equalled the number of sections that ended
up drifting, 1:1: 62 repairs / 62 sections (V1b), 58/58 (V2a). A repair that had *fixed*
drift would not leave the section drifting. (V1's single seat is *not* explained by this —
that arm made zero repairs — and is still open; V0's 24 are its own non-atomic race.)

A controlled pair of runs isolated it, same load (V1b, ramp 100 → 2000/s, 25 s), changing
only the sweep's aggressiveness:

| arm | sweep | p99 | repairs | drifted sections | net drift | oversold |
|---|---|---|---|---|---|---|
| A | disabled | 5122 ms | 0 | 0 | 0 | **0** |
| B | every 2 s, 200 ms window | 5274 ms | 30 | 30 | **−447** | 0 |
| full ramp | defaults (30 s, 5 s) | 7363 ms | 62 | 62 | (−1461 absolute) | **71** |

The sign is the finding. `seatsBooked − rows` ended **negative**: the counter was *below*
the truth, which is precisely the direction that lets the atomic guard hand out a seat that
is already sold. The guarantee stated above ("drift is only ever in the safe direction")
was false as soon as the assumption behind it failed.

A first attempt at the fix — decline any section with a claim in flight — moved V1b and V2a
from 71/29 oversold seats to **6/6**, with the drift still landing negative (`net −23`,
`net −150`) and V1 making one repair it should not have made. That is where the second window
in the next section came from; the numbers in the re-measurement table are the final ones.

### Why

The residual assumption was that a claim's insert is one indexed write, so 5 s of quiet is
enormous margin. Under the ramp, p99 latency was 7.4 s — longer than the window — so:

```
t+0   guard:   seatsBooked 50 → 51, updatedAt = t0   (insert queued behind ~10k ops)
t+1   sweep:   counts rows = 49                       (the insert has not landed)
t+6   sweep:   updatedAt is 6 s old ⇒ "quiescent" ⇒ seatsBooked := 49
t+7   insert:  lands ⇒ rows = 50, counter = 49        ← one seat sold twice
```

The compare-and-set does not help here, and that is the subtle part: it defends the window
between the sweep's *read* and its *write*. It cannot defend the count itself, because the
count was taken before the insert landed. The rows moved; the counter did not. The repair
was correct by its own logic and wrong by the system's.

This is a time proxy for a fact — "no claim is in flight on this section" — and the proxy
breaks whenever latency exceeds the window. The window is therefore not a guard, it is a
hint.

### What changed

The fact is available exactly, in-process, so it is now recorded exactly:

1. **`InFlightClaims`** (`apps/api/src/infra/in-flight-claims.ts`) counts claims per
   section. `claim()` enters before its first write and exits in a `finally` — on the
   success path, on a 409, on a 503, on a throw. Every strategy is covered, including V2's
   gate call: a claim holding a Redis budget unit and not yet holding a row is just as
   invisible to a count as one that only ran the guard.
2. **A sweep treats a section as busy unless it has been still since the count was taken.**
   "Still" has two halves, and the first version of this fix only had one. A claim can also
   *finish* between the pass taking its count and reaching that section: nothing is in
   flight by then, but the row landed after the read, so the count is short by one seat. So
   the gauge is paired with a per-section completion counter, snapshotted **before** the
   aggregation, and a repair is declined unless nothing is running *and* nothing has
   finished since. (The ramp caught this too: `v1/ramp` ended with `seatsBooked` 7 below the
   rows on one section, and V1 — where counter and row are written in one transaction and
   nothing else can move them apart — can only have been drifted by a repair.) The check is
   repeated immediately before the write; the compare-and-set still covers a claim admitted
   between the check and the write.
3. **A repair writes nothing derived from a count taken on a busy section** — neither the
   counter nor, for V2, the budget (`capacity − count` is an over-estimate while a claim is
   in flight, so writing it hands the gate back a seat it has already given out).
4. **The quiet window stays**, demoted to the second line: it is the only cross-process
   guard there is, and it still catches an insert delayed past the moment the count was read.
5. **Drift is no longer counted for a section the pass declined to judge.** A high counter
   under a mid-insert claim is not drift, and counting it made a busy healthy system look
   broken — which is how a metric stops being read.

The boot pass is unchanged: it runs before this process serves a claim, so the gauge is
empty by construction, and a leak left by a crash is exactly what it exists to repair.

### The guarantee, restated

> The counter and the Redis budget converge to `count(active)` within one interval after
> the last in-flight request settles. While a claim is in flight for a section in this
> process, no pass rewrites anything derived from a count taken on it. A crash is repaired
> at boot, before traffic is served.

### What this does not fix

The gauge is per process. On more than one API instance, a section held by another
instance looks idle here — as it did before this amendment — so the quiet window remains
the cross-process guard and its limitation remains real: a claim whose insert outlives
`RECONCILE_QUIESCENCE_MS` in *another* process can still be reclaimed early. Closing that
needs either option A (a lease on the claim path, with the Redis dependency it implies) or
a single writer per section; both are bigger than this build and are recorded here rather
than silently assumed. The deployment is one API instance, and that is now a stated
precondition of the guarantee, not an incidental detail.

Test: `test/reconciler.e2e-spec.ts` → *"leaves a section alone while a claim is in flight,
however stale its last write"* (300 s stale, so the quiet window cannot be the reason it is
skipped) and *"clears the gauge after a claim, whether it wins or loses"*.
