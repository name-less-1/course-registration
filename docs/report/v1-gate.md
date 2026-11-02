# V1 gate — correct, and expensive

**Date:** 2026-11-02 · Week 2 gate (README §10)
**Status:** **GO.** 1 seat / 500 concurrent → **exactly one winner**, zero oversell,
confirmed in Mongo. The cost is visible, measured, and exactly where the plan predicted it.

---

## 1. What changed

V0 read, checked, then wrote. V1 makes the whole decision one transaction:

```ts
await session.withTransaction(
  async () => {
    const s = await sections.findOne({ _id }, { session });        // snapshot read
    if (s.seatsBooked >= s.capacity) throw new ConflictException(); // guard
    await sections.updateOne(
      { _id, $expr: { $lt: ["$seatsBooked", "$capacity"] } },       // guard again, in the write
      { $inc: { seatsBooked: 1 } },
      { session },
    );
    await registrations.create([{ studentId, sectionId, status: "active", idempotencyKey }], { session });
  },
  { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } },
);
```

Three properties carry the correctness:

1. **Snapshot read** — the transaction cannot see a `seatsBooked` written after it started.
2. **The guard is repeated in the update predicate.** A snapshot is not a lock; the `$expr`
   makes the write itself refuse to exceed capacity even if the read was somehow stale.
3. **Both writes are in one transaction.** If the insert fails, the `$inc` rolls back — the
   seat leak V0 has is structurally impossible here.

`withTransaction` also retries on `TransientTransactionError` (which is what a `WriteConflict`
on one hot document becomes). That retry is the source of the latency in §4.

Idempotency is additive, not required: a request that carries `idempotencyKey` gets a replay
lookup first, and a duplicate key inside the transaction is answered with the original row
instead of a `409`.

## 2. The gate, as specified

`SECTION_ID=<capacity-1 section> STUDENTS=500 k6 run load/k6/herd.js` — 500 distinct students,
all firing at t=0. `SEAT_STRATEGY=v1`, fresh `pnpm seed`.

| Run | Capacity | `created` | `conflict` | transport errors | **Active in Mongo** | **Oversell** |
|---|---|---|---|---|---|---|
| Exactly-one-winner | 1 | **1** | 328 | 171 | **1** | **0** |
| Fill | 30 | **30** | 357 | 113 | **30** | **0** |

```
cap 1   booked 1   active 1   oversell 0
cap 30  booked 30  active 30  oversell 0
```

Raw: [`evidence/v1-burst-500-students-cap1.json`](./evidence/v1-burst-500-students-cap1.json),
[`evidence/v1-burst-500-students-cap30.json`](./evidence/v1-burst-500-students-cap30.json).

The `transport errors` column is not noise to be waved away this time — see §5.

## 3. The same invariants, in-process

`pnpm test:invariants` with `SEAT_STRATEGY=v1` — the identical file that is red on V0, not one
assertion edited:

| Test | V0 | V1 |
|---|---|---|
| Exactly-one-winner (1 seat, 300 concurrent) | 54 winners, oversell 53 | **1 winner, 299 conflicts, oversell 0** |
| Fill (50 seats, 300 concurrent) | 298 created, oversell 248 | **50 created, 250 conflicts, oversell 0** |
| Idempotency (one key × 50) | leaks the counter (see below) | **50 × 201, 1 row, `seatsBooked` 1** |

Raw: [`evidence/v1-invariants.txt`](./evidence/v1-invariants.txt).

The idempotency case is worth calling out because V0 answers the same request 49 times out of 50
with a `409` while still charging the seat. Measured directly: V0, one key fired 50×, leaves
**one row and `seatsBooked: 50`**. V1 leaves one row and `seatsBooked: 1`, because the increments
that aborted were in the same transaction as the insert that failed.

## 4. What correctness costs

| Workload | p50 | p95 | p99 |
|---|---|---|---|
| V1, 500 burst, cap 1 (499 of 500 rejected) | 61.6 ms | 561.8 ms | **604.4 ms** |
| V1, 500 burst, cap 30 (30 accepted, 470 contended) | 61.8 ms | 12 299.5 ms | **12 310.1 ms** |
| V0 baseline, 100 VUs sustained | 119.5 ms | 248.8 ms | 274.2 ms |

**The expensive case is not the full section — it is the section with a seat left.** With
capacity 1, the single winner commits and the other 499 fail on the snapshot read: cheap, no
write, no retry, p99 604 ms. With 30 seats, thirty transactions win and the remaining 470 fight
over the same document; `WriteConflict` → `TransientTransactionError` → the driver replays the
whole transaction body. p99 goes to **12.3 seconds** — 20× worse than the 1-seat case, and
`http_req_duration p(99)<3000` was crossed, so k6 exited non-zero. That threshold firing is the
finding, not a bug in the harness.

The in-process suite shows the same asymmetry independently: the 1-seat test finishes in 1.7 s,
the 50-seat fill test takes **17.0 s**.

This is precisely the prediction in README §5 — *"WriteConflict retry storm; p99 explodes on hot
sections"* — and it is the number V1b and V2 have to beat.

## 5. Threats to validity

| Threat | Reading |
|---|---|
| 171 / 113 connection refusals | With transactions taking seconds, the listen backlog fills and Windows resets new connections. This is **server saturation expressed at the TCP layer**, not a generator artifact (contrast the V0 bursts, where the API stayed responsive). It also means the offered load was effectively 329 and 387 requests, not 500 — the achieved counts are still exactly capacity, which is the point. |
| p99 measured across a burst, not steady state | The burst is the gate because it is the registration-day shape. The sustained-load comparison lands with V2. |
| Generator and SUT on one host | Shared with V0; comparisons are like-for-like. |
| Client-side retry of refusals | Only `ECONNREFUSED` is retried (the request never reached the server), so no claim is double-counted. |

## 6. Decision

**Go.** Correctness is achieved on the stated gate, the invariants pass unedited, and the price
is quantified rather than hidden. V1 stays as the correctness baseline; nothing about it should
be tuned to make the benchmark look better.

Next: **V1b** — single-document atomic guard + compensation, no transaction. The question it has
to answer is whether it keeps V1's zero-oversell while removing the retry storm, and what it
gives up (a crash between the guard and the insert leaks a seat until the reconciler runs).
