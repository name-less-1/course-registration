# The reconciler, and chaos #1 — V1b's leak is bounded

**Date:** 2026-11-06 · Week 3
**Status:** **GO.** The reconciler rebuilds the counter from `registrations` at boot and every
30 s, a crash between the guard and the insert is repaired in **3.2–3.6 s** (bound: 10 s), and
no oversell is possible in the window, before or after the repair.

---

## 1. Why this was blocking, in one paragraph

V1b decides capacity with a single atomic write — `$expr` in the update predicate, `$inc` as the
update. That is correct at commit and it is fast, and it is what ADR-0002 chose. It is also two
writes: the counter goes up, then the row is inserted. A process that dies between them leaves a
seat counted with no registration behind it. Nothing in the claim path can see that, because the
claim is what died. Until something recounted `registrations`, "V1b is correct" was a statement
about the requests that were allowed to finish — which is exactly the assumption a registration
system is not allowed to make on registration day.

`reconcile_drift` is therefore not a dashboard nicety: it is the number that says how far the
cache is from the truth, and 0 is the only acceptable steady state.

## 2. What the reconciler does

| Pass | When | Guards | Why |
|---|---|---|---|
| `boot` | `onApplicationBootstrap`, awaited before `listen` binds | none — writes the count unconditionally | the process that just died is this process; nothing of ours is in flight, and registration traffic must not be served against a counter we already know is stale |
| `sweep` | every `RECONCILE_INTERVAL_MS` (30 s) | in-flight gauge + quiet window + compare-and-set | a claim may be holding a seat right now |

> The sweep's guards were extended on 2026-11-11: the quiet window alone was not enough once
> latency exceeded it, and the sweep oversold on the ramp profile. See
> [ramp-oversell.md](ramp-oversell.md) and the [ADR-0003 amendment](../adr/0003-reconciler-repair-window.md#amendment-2026-11-11-the-quiet-window-is-not-a-guard-under-load).

Both compute `count(active registrations)` per section with **one** aggregation and rebuild
`seatsBooked`; under V2 they also rebuild the gate budget as `capacity − count`.

Measured on the seeded catalogue (201 sections, 4 demo + 10 000 load students):

| | |
|---|---|
| boot rebuild | **546 ms**, 201 sections, 200 Redis keys written |
| sweep, nothing wrong | **10 ms** |
| sweep, one repaired section | ~5 ms extra |

A sweep that finds nothing must be cheap, otherwise the observer becomes a source of load on the
thing it is measuring.

## 3. The part PLAN §6's snippet gets wrong

PLAN §6 suggests:

```ts
await withLock(`reconcile:${sectionId}`, async () => {
  const active = await registrations.countDocuments({ sectionId, status: "active" });
  await redis.set(`seat:${sectionId}`, Math.max(0, capacity - active));
});
```

The lock is held by the reconciler only. The claim path writes twice — increment, then insert —
and between those writes the section is **byte-for-byte identical** to one that leaked a seat.
A repair that counts in that gap reclaims a seat a live claim is holding. The claim's row then
lands, `seatsBooked` is one *below* the truth, and the next claim through the guard can take a
seat that does not exist. That is oversell: the one direction ADR-0002 forbids.

Making the claim path take the lock would fix it and would put a Redis round trip on every V1b
claim — the strategy whose whole argument is that it needs nothing but Mongo. So the repair
carries the guards instead ([ADR-0003](../adr/0003-reconciler-repair-window.md)):

- **Lowering** a counter requires the section to have been untouched for
  `RECONCILE_QUIESCENCE_MS` (5 s) **and** writes with a compare-and-set on
  `(seatsBooked, updatedAt)`. A claim that lands mid-repair makes the update match nothing.
- **Raising** a counter is unconditional. If the counter is below the count, the guard is
  already too permissive; every extra count makes it stricter.
- The per-section lease from PLAN §6 stays, for *reconcilers*: two passes must not repair the
  same section, because the second one's count is older than the first one's write.

Residual assumption, stated rather than hidden: an insert slower than the quiet window is
indistinguishable from a leak, and one seat can be reclaimed early. The insert is one indexed
document write; the delayed row then makes the counter *low*, which the next sweep's
unconditional raise fixes. The alternative — option A above — costs a round trip on every claim.

## 4. Chaos #1

`pnpm --filter @seatlock/api chaos:1` owns the API's lifecycle: it spawns the process on its own
port, kills it by arming a chaos flag (a real `process.exit(137)`, not a throw — a throw would be
compensated and there would be no leak to repair), observes the leak, restarts, and measures.

```
=== chaos: after-guard (FAIL_AFTER_GUARD=1) ===
  ok   fixture section 6aed8b327cd24508ad4c6483 capacity=3
  ok   API up with the chaos point armed
  ok   student signed up through the real signup path
  ok   API killed with code 137 inside the claim handler
  leak: rows=0 seatsBooked=1 redis_budget=2 capacity=3
  ok   leak is one seat, in the safe direction
  ok   restarted and healthy in 3525ms (boot reconcile awaited)
  ok   drift zero 3530ms after the restart
  reconcile: boot_runs=1 repairs(mongo=1 redis=1) last_drift(mongo=1 redis=1)
  ok   the reconciler reports the repair, in the store that leaked
  race: created=3 conflict=2 other=0 rows=3 seatsBooked=3 budget=0
  ok   capacity seats, no oversell, counter exact

=== chaos: after-redis-decr (FAIL_AFTER_REDIS_DECR=1) ===
  ok   fixture section 6aed8b397cd24508ad4c6485 capacity=3
  ok   API up with the chaos point armed
  ok   student signed up through the real signup path
  ok   API killed with code 137 inside the claim handler
  leak: rows=0 seatsBooked=0 redis_budget=2 capacity=3
  ok   leak is one seat, in the safe direction
  ok   restarted and healthy in 3626ms (boot reconcile awaited)
  ok   drift zero 3632ms after the restart
  reconcile: boot_runs=1 repairs(mongo=0 redis=1) last_drift(mongo=0 redis=1)
  ok   the reconciler reports the repair, in the store that leaked
  race: created=3 conflict=2 other=0 rows=3 seatsBooked=3 budget=0
  ok   capacity seats, no oversell, counter exact

chaos #1 passed: both leaks repaired at boot, zero oversell after repair
```

Four things are being asserted, in order:

1. **The kill is a kill.** Exit code 137, the claim never answered, no `finally` ran.
2. **The leak is pessimistic.** `rows = 0` while `seatsBooked = 1` (or the budget is short by
   one). Nothing was counted *below* the rows, which is the direction that would oversell.
3. **The repair is the reconciler's, not a coincidence.** The restarted process reports
   `reconcile_runs_total{mode="boot",result="ok"} = 1` and a repair in *the store that leaked* —
   `mongo=1` for the guard, `redis=1` for the gate. The drift gauge holds the value the pass
   found, so `last_drift` is 1 before it is 0.
4. **Zero oversell after the repair.** Capacity 3, five claimants, three rows: `created=3
   conflict=2 other=0`, `seatsBooked = rows = 3`, budget 0. The crash did not hand anyone a
   phantom seat.

Convergence: **3.2–3.6 s** from kill to clean, against PLAN's 10 s bound. That is boot time, not
sweep time: the repair happens before the server accepts a claim, so a restart converges faster
than a sweep ever could.

## 5. What changed in the verdict

`docs/report/v1b-gate.md` ended with "NOT YET GO on crash-safety — that needs the reconciler".
That qualification is now discharged: the leak exists, it is one seat, it is in the safe
direction, and it is closed before traffic is served. **V1b is GO.**

The claim is narrower than "V1b is crash-proof", and it is worth writing down precisely:

> No request oversells. A crash can hold a seat that nobody owns, for at most one restart. The
> system repairs it before serving again, and the repair is visible as `reconcile_drift`.

## 6. Limits of this evidence

- One API instance. The lease makes two reconcilers safe; it does not make a rolling restart
  safe, because the boot pass writes unconditionally. A second instance serving traffic while
  the first boots would need the quiet window in `boot` too.
- Two crash points, both deterministic (`process.exit` at a known line). A real kill -9 lands
  anywhere; the state machine has three writes, so these two cover the two windows that matter
  and the third (after the insert) is indistinguishable from success.
- Convergence is bounded by restart, so it is measured against boot time, not against the sweep
  interval. Drift that appears *while running* (a failed compensation, a flushed Redis) is
  bounded by the sweep instead: one interval after the section goes quiet.

## 7. Reproduce

```bash
pnpm --filter @seatlock/api build
# nothing else may be reconciling the same database: the script refuses to run if it finds
# another API instance (its sweep would repair the leak first)
pnpm --filter @seatlock/api chaos:1
```

Supporting tests: `pnpm --filter @seatlock/api test:reconciler` (6/6 — leak closed, a fresh
counter is never lowered, a low counter is raised immediately, a held lease is skipped, a second
pass is a no-op, boot repairs a leak that is milliseconds old).
