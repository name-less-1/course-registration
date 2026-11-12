# Chaos #2 and #3: the answer never arrives, and the cache disappears

**Date:** 2026-11-12 · Week 4
**Status:** both pass. Transcripts: [`evidence/chaos-2.txt`](evidence/chaos-2.txt),
[`evidence/chaos-3.txt`](evidence/chaos-3.txt). Chaos #3 also found a real availability bug in
`/health`, fixed in the same change.

---

Chaos #1 ([report](reconciler-and-chaos-1.md)) proved the reconciler: kill the process between the
guard's increment and the row's insert, and the next boot repairs the leak in 3.2 s. These two are
about the cases chaos #1 does not cover — one where *nothing* is broken in the database, and one
where the component the whole V2 design depends on simply is not there.

| test | the failure | what it proves |
|---|---|---|
| **#2** | the row is committed, the response never arrives | exactly-once survives a client that does not know it won |
| **#3** | Redis is stopped mid-flight | V2a degrades to V1b's guarantee; V2b sheds instead of guessing |

## 1. Chaos #2 — sold, and unacknowledged

The most ordinary distributed failure there is: the process dies after the insert, before the
response. Nothing leaked, no repair is needed, and the database is *correct*. The student's view is
not: they saw a network error and cannot tell whether they hold a seat.

`FAIL_AFTER_COMMIT` calls `process.exit(137)` inside the claim path — no `finally`, no
compensation, no response, the same thing an OOM kill does. Then the test:

1. claims with a known idempotency key, armed;
2. observes the state while the process is dead;
3. restarts and re-sends **the same key**;
4. fills the section and oversubscribes it.

```
=== chaos #2: killed after commit, before the response ===
  ok   fixture section 6af56a7d06810491f001fdf8 capacity=3
  ok   API killed with code 137 after the commit
  state: rows=1 seatsBooked=1 redis_budget=2 capacity=3
  ok   restarted and healthy in 3283ms
  after restart 3288ms: rows=1 seatsBooked=1 budget=2 (budget 10s bound)
  retry: status=201 registrationId=6af56a8123cfd57045185315 rows=1 seatsBooked=1
  ok   exactly-once survives a client that never heard the answer
  filled: rows=3 seatsBooked=3 budget=0 capacity=3
  ok   capacity seats, no oversell, one answer per key
```

The number that matters is `rows=1` after the retry, and that the retry's `registrationId` is the
**same `_id`** as the row the dead process wrote — not merely "a 201". A retry that books a second
seat and returns a fresh id would look identical to a naive test.

The seat is not leaked under V2 either: the budget reads 2/3, because the gate's decrement and the
row committed together before the process died. That is the difference between chaos #1 (guard
incremented, row missing — a leak the reconciler must repair) and #2 (row exists — nothing to
repair, and the gate's unit was spent on a seat that is real).

## 2. Chaos #3 — the cache goes away

V2's gate lives in Redis. The test stops the `seatlock-redis` container with the section partially
sold, fires five claims at a capacity-3 section while it is down, restarts it, then fires three more.

```
capacity = 3, outage claimants = 5, recovery claimants = 3
```

| | V2a (`SEAT_FAIL_MODE=open`) | V2b (`SEAT_FAIL_MODE=closed`) |
|---|---|---|
| outage claims | **3 created, 2 conflict, 0 shed** | **0 created, 0 conflict, 5 shed** |
| writes during the outage | 3 rows, counter 3 | none |
| health during outage | `gate.state = bypassed` | `gate.state = shedding` |
| recovery | stays full: every claim 409, budget squeezed to 0 | resumes selling: 3 created, then 409 |
| final state | `rows=3 seatsBooked=3 budget=0` | `rows=3 seatsBooked=3 budget=0` |

Both are correct, and they are different products. **Fail-open** keeps registration running by
falling back to V1b's guarantee: the atomic guard is still a ceiling, so the section still sells
exactly three seats — it just loses the gate's early rejection under load. **Fail-closed** refuses
to guess: every claim is a `503`, nothing is written, and the section resumes when Redis returns.

The distinction is only visible under a fault, which is why it is a chaos test and not a load run —
under load, both modes are identical because Redis never leaves.

### 2.1 Two assertions that had to change

Worth recording, because both were the test being wrong rather than the system:

- **"The gate itself must be refusing"** was asserted over a *parallel* burst of three recovery
  claims. All three were admitted by a budget that was still stale-high and refused by the guard —
  correct behaviour, but it proves the guard. The claim is now made deterministically: after the
  burst, the budget must read 0, and a *sequential* probe claim must be refused by the gate, checked
  as a delta in `redis_claims_total{result="rejected"}`.
- **The budget can survive the restart.** Redis runs without AOF by design, but `docker stop` saves
  an RDB, so the pre-outage budget came back intact. The test now treats both "stale-high" and
  "absent, reseeded from Mongo" as valid starting points — which is what the code actually handles.

## 3. The bug chaos #3 found

The first run of chaos #3 failed for a reason nobody asked about: `/health` never answered while
Redis was down.

```
chaos #3 FAILED: gate never reported bypassed within 30000ms
                 (last: "The operation was aborted due to timeout")
```

ioredis queues commands while it reconnects, so `redis.ping()` against a stopped container does not
reject — it waits in the offline queue for the connection to return. The readiness probe therefore
blocked for exactly as long as the outage lasted, which is precisely when a load balancer is asking
it whether the instance is alive. An orchestrator would have concluded the API was dead and killed
it — turning a cache outage into an API outage, in the one mode (`open`) designed to survive it.

The fix: probe with a 500 ms bound and report `error: no answer in 500ms` instead of hanging.

```
before:  the request never returned; the test's own 30 s client timeout fired
after :  health during outage: redis="error: no answer in 500ms"
         gate={"mode":"open","state":"bypassed"}
```

The status was already right — `bypassed` / `shedding` — it just could not be read. (When a claim is
in flight rather than just the probe, the gate's own command fails fast with ioredis's
`max retries per request` error instead, which is the other legitimate way to learn Redis is gone.)
This is the kind of finding a campaign cannot produce: every load arm has Redis answering.

## 4. What these do not cover

- **No network partition.** Both tests stop a container, which is a clean, observable disconnect.
  A half-open connection (packets dropped, socket alive) is the harder case and is not tested.
- **A single API instance.** The reconciler's cross-process guarantee, and the in-flight gauge's
  scope, are stated in [ADR-0003](../adr/0003-reconciler-repair-window.md).
- **No Redis failover.** The gate's behaviour is measured against one Redis that disappears and
  returns, not a replica promoted with a stale budget.
- **Chaos #2 covers V2 only.** The idempotency key is enforced by a partial unique index and a
  lookup on the same path for every strategy, but the killed-process test runs on V2.

## 5. Reproducing

```bash
pnpm --filter @seatlock/api build     # both tests drive dist/main.js
pnpm --filter @seatlock/api chaos:2   # port 3011
pnpm --filter @seatlock/api chaos:3   # port 3012, stops and restores seatlock-redis
```

Both scripts own their port and refuse to start if another API answers on it. `chaos:3` restores
the Redis container in a `finally`, including when an assertion fails.
