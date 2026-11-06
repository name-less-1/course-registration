# V1b gate — the same guarantee without the transaction

**Date:** 2026-11-03 · Week 2, ahead of schedule
**Status:** **GO on throughput and correctness. NOT YET GO on crash-safety** — that needs the
reconciler (Week 3). Zero oversell verified in Mongo; p99 on the contended fill went from
**13.5 s to 125 ms**.

> **Update, 2026-11-06.** The reconciler exists and chaos #1 passed: a kill between the guard and
> the insert leaks exactly one seat, in the safe direction, and it is repaired **3.2–3.6 s**
> after the restart, before the restarted process serves a claim. That discharges the
> qualification above. **V1b is GO.** Evidence and limits:
> [`reconciler-and-chaos-1.md`](reconciler-and-chaos-1.md).

---

## 1. What changed

V1 decided capacity inside a transaction, so a `WriteConflict` on one hot document forced the
driver to replay the whole transaction body — the retry storm that produced 12–13 s tails. V1b
moves the decision into the update itself, because the decision genuinely lives in one document:

```ts
const bumped = await sections.findOneAndUpdate(
  { _id: sectionOid, $expr: { $lt: ["$seatsBooked", "$capacity"] } },  // the guard
  { $inc: { seatsBooked: 1 } },                                        // the decision
  { returnDocument: "after", projection: { termId: 1 } },
);
if (!bumped) throw new ConflictException("section is full");

try {
  await registrations.create({ studentId, sectionId, termId: bumped.termId, status: "active", idempotencyKey });
} catch (err) {
  await sections.updateOne({ _id: sectionOid }, { $inc: { seatsBooked: -1 } }); // compensate
  throw err;
}
```

Three properties carry it (argued in [ADR-0002](../adr/0002-transaction-vs-atomic-guard.md)):

1. **The guard is the predicate.** If the `$inc` applied, a seat was free at the instant of the
   write. No snapshot, nothing to go stale, nothing to replay.
2. **Compensation is exhaustive.** Any failure after the guard gives the seat back. The unique
   `(studentId, sectionId)` index is what makes the decrement safe: an insert that failed created
   no row, so the seat cannot be handed out twice.
3. **A crash between guard and insert leaks a seat in the safe direction.** The counter goes
   *high*, so we under-admit. Oversell requires the counter to go low, and nothing in this path
   lowers it except a compensating decrement that only runs when no row exists.

That last point is the entire trade: **seat is not lost, it is temporarily unavailable**, until
the reconciler rebuilds the counter from `countDocuments({ sectionId, status: "active" })`.

## 2. The invariant suite, unedited

Same file, same assertions, `SEAT_STRATEGY=v1b` — the file that is red on V0 and green on V1:

| Test | V0 | V1 | V1b |
|---|---|---|---|
| Exactly-one-winner (1 seat, 300 concurrent) | 54 winners, oversell 53 | 1 winner, oversell 0 | **1 winner, 299 conflicts, oversell 0** |
| Fill (50 seats, 300 concurrent) | 298 created, oversell 248 | 50 created, oversell 0 | **50 created, 250 conflicts, oversell 0** |
| Idempotency (one key × 50) | 1 row, `seatsBooked` 50 | 1 row, `seatsBooked` 1 | **50 × 201, 1 row, `seatsBooked` 1** |

`3 passed, 3 total`. Raw: [`evidence/v1b-invariants.txt`](./evidence/v1b-invariants.txt).

The cache-agrees assertion (`seatsBooked == active`) holds because compensation runs inline for
every non-crash failure; the leak only opens when the process dies mid-request.

## 3. The gate: 500 students, one burst, verified in Mongo

`SECTION_ID=<id> STUDENTS=500 k6 run load/k6/herd.js`, fresh `pnpm seed`, `SEAT_STRATEGY=v1b`:

| Run | Capacity | `created` | `conflict` | transport errors | **Active in Mongo** | **Oversell** |
|---|---|---|---|---|---|---|
| Exactly-one-winner | 1 | **1** | 296 | 203 | **1** | **0** |
| Fill | 30 | **30** | 268 | 202 | **30** | **0** |

```
6ae96dc25a2903bf786a44f9 cap 1  booked 1  active 1  oversell 0
6ae96dc25a2903bf786a4431 cap 30 booked 30 active 30 oversell 0
```

Raw: [`evidence/v1b-burst-500-students-cap1.json`](./evidence/v1b-burst-500-students-cap1.json),
[`evidence/v1b-burst-500-students-cap30.json`](./evidence/v1b-burst-500-students-cap30.json).

## 4. The comparison that actually decides it

Burst numbers are not comparable across versions: the two runs refuse different numbers of
connections at the accept queue (V1 lost 113–171 of 500; V1b lost 202 in this pair), so the
percentiles describe different workloads. The honest instrument is a **fixed arrival rate**, where
every request is served and both versions see the same 500 students:

```bash
MODE=rate RATE=100 DURATION=5s STUDENTS=500 SECTION_ID=<id> k6 run load/k6/herd.js
```

| Version | Section | created | conflict | transport errors | p50 | p95 | p99 |
|---|---|---|---|---|---|---|---|
| **V1** | 30 seats | 30 | 470 | 0 | 133.5 ms | 12 968.7 ms | **13 465.9 ms** |
| **V1b** | 30 seats | 30 | 471 | 0 | **91.2 ms** | **116.3 ms** | **125.1 ms** |
| **V1** | 1 seat | 1 | 499 | 0 | 69.0 ms | 119.3 ms | 129.0 ms |
| **V1b** | 1 seat | 1 | 499 | 0 | 65.1 ms | 117.0 ms | **126.0 ms** |

Raw: [`evidence/v1-rate100-500-students-cap30.json`](./evidence/v1-rate100-500-students-cap30.json),
[`evidence/v1-rate100-500-students-cap1.json`](./evidence/v1-rate100-500-students-cap1.json),
[`evidence/v1b-rate100-500-students-cap30.json`](./evidence/v1b-rate100-500-students-cap30.json),
[`evidence/v1b-rate100-500-students-cap1.json`](./evidence/v1b-rate100-500-students-cap1.json).

On the case that motivated the whole exercise — a section with a few seats left and 470
contenders — **p99 falls by 108× and p50 by 32%**, and V1's p99 crosses the 3 s threshold while
V1b finishes two orders of magnitude inside it. On the already-full section the two are
indistinguishable (126 vs 129 ms), which makes sense: both fail fast, and the extra existence
lookup V1b pays to answer `404` rather than `409` is cheap.

Every one of those 500 requests was served. No accept-queue noise is present in this table.

## 5. What V1b gives up

| Risk | Status |
|---|---|
| Crash between guard and insert leaks a seat | **Untested.** It is a real leak window; the reconciler is what closes it. Not shippable until chaos #1 proves the repair, which is why this gate is "GO, not yet crash-safe". |
| Counter drift accumulates over time | Requires the periodic rebuild, not just boot-time. Week 3. |
| One extra document write per rejected claim | Measured in the table: the full-section case is 3 ms *better* than V1, so the extra lookup is not the cost that matters. |
| Compensation counter is new surface | `seat_compensations_total{reason}` exists so the rollback rate is visible rather than assumed. |

The honest one-line summary: **V1 is correct under crash; V1b is correct while it is running.**
The reconciler must make the second claim survivable before either is the default deployment.

## 6. Threats to validity

| Threat | Reading |
|---|---|
| Bursts refuse 100–200 connections | Windows accept-queue resets under instant arrival, on both versions. Reported, then set aside: §4 exists precisely because bursts cannot compare versions. |
| Rate mode with 500 pre-allocated VUs | Token reuse means a stray duplicate-key `409` could appear; in these runs `created + conflict = 500` exactly, so no duplicate occurred. |
| Single host, generator and SUT together | Shared by every run in the campaign. V1b is faster on the same host, so the *direction* is safe; absolute numbers are not portable. |
| One sample per cell | p99 varies run to run; the effect here is 108×, far outside the noise already observed (V1's p99 was 12.3 s in one run and 13.5 s in the next). |

## 7. Decision

**Go for V1b as the throughput path; V1 remains the correctness reference.** The next gate is not
another benchmark — it is chaos: kill the process between the guard and the insert, then show the
reconciler heals the drift within the bound (target < 10 s). That work is Week 3, together with V2,
which puts the Redis admission budget in front of V1b.
