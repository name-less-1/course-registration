# The reconciler was overselling on the ramp

**Date:** 2026-11-11 · Week 4
**Status:** **Fixed and re-measured.** The sweep was rewriting counters from counts taken while
claims were still inserting, and from counts taken before a claim finished. It now declines any
section that has not been still since it took its count. On the ramp: V1b **71 → 0** oversold, V2a
**29 → 0**, V1 **1 → 0**, with zero repairs and zero drift on all three, while the sweep still ran
and declined 249 / 19 / 339 sections it could not judge. [ADR-0003](../adr/0003-reconciler-repair-window.md)
carries the amendment.

---

## 1. The reading that did not fit

Four strategies, one workload, one dataset. On `herd-1`, `herd-fill`, `baseline` and `soak`
every arm sold what it should. On `ramp` — the only profile whose latency exceeds the
reconciler's quiet window — every arm oversold:

| arm | p99 | oversold seats | sections | `reconcile_repairs_total` | drifted sections |
|---|---|---|---|---|---|
| v0 / ramp | 3419 ms | 24 | 13 | — (control) | 1 |
| v1 / ramp | 60 000 ms (client timeout) | 1 | 1 | **0** | 14 |
| v1b / ramp | 7363 ms | **71** | 6 | **62** | **62** |
| v2a / ramp | — | **29** | — | **58** | **58** |

V0 overselling is the control working: it is the non-atomic read-then-write, and it is in the
campaign to prove the workload is concurrent. V1b and V2a overselling is not: the atomic guard
is `findOneAndUpdate({ $expr: { $lt: ["$seatsBooked", "$capacity"] } }, { $inc: … })`, and no
amount of concurrency can make that predicate true when the counter equals the capacity.

Four independent oversell bugs is not a hypothesis anyone should believe. One shared component
is. V1b and V2a share the reconciler, and the giveaway is the 1:1 ratio in the last two
columns: **62 repairs, 62 sections still drifted**; **58, 58**. A repair that fixed drift would
leave the section clean. These repairs were creating it.

## 2. Isolating it

One arm, one workload (V1b, ramp 100 → 2000 claims/s over 25 s), two settings, nothing else
changed:

| arm | sweep | p99 | repairs | drifted sections | `seatsBooked − rows` | oversold |
|---|---|---|---|---|---|---|
| A | disabled (`RECONCILE_INTERVAL_MS=86400000`) | 5122 ms | 0 | 0 | **0** | **0** |
| B | every 2 s, 200 ms window | 5274 ms | 30 | 30 | **−447** | 0 |

Same load, same latencies, and the only difference is whether the sweep ran. Arm B did not just
drift: it drifted **negative**. `seatsBooked` ended *below* the row count on 30 sections, by 447
seats in total. A counter below the truth is a guard that will admit a claim to a full section —
that is the oversell direction, and in a 25-second arm the sections simply did not get another
claim before the run ended. The full-length ramp did.

## 3. The mechanism

ADR-0003 assumed the gap between the guard's `$inc` and the row's `insertOne` is "one indexed
document write", so 5 s of quiescence is enormous margin. Under the ramp, p99 latency was
7.4 s — longer than the window:

```
t+0     guard:   seatsBooked 50 → 51, updatedAt = t0     (insert queued behind ~10k ops)
t+1     sweep:   counts rows = 49                        (the insert has not landed)
t+6     sweep:   updatedAt is 6 s old ⇒ "quiescent" ⇒ seatsBooked := 49
t+7     insert:  lands ⇒ rows = 50, counter = 49         ← one seat sold twice
```

The compare-and-set does **not** catch this, and that is the part worth reading twice. The CAS
compares `(seatsBooked, updatedAt)` at the moment of the write, so it aborts when a claim moves
the counter *between the sweep's read and its write*. Here the counter did not move — the rows
did, and they moved after the count was taken. The repair was internally consistent and wrong
about the system.

The deeper error is category: **the quiet window is a time proxy for "no claim is in flight on
this section."** A proxy is only as good as the margin between the quantity it substitutes and
the time it measures. When latency crosses that margin, the proxy does not degrade gracefully —
it inverts, and the component whose job is preventing oversell starts causing it.

## 4. The fix

The fact the window approximates is available exactly, in-process, so it is now recorded
exactly.

| layer | before | after |
|---|---|---|
| claim path | nothing to see | `claim()` enters a per-section gauge before its first write and leaves in a `finally` — success, 409, 503 or throw |
| sweep, counter | lower only if untouched for `RECONCILE_QUIESCENCE_MS` | `busy` unless the section has been still since the count was taken; the check is repeated immediately before the write |
| sweep, V2 budget | written from the same count | same condition: `capacity − count` over-estimates what is left while a claim is pending, and writing it hands the gate back a seat it already gave out |
| drift metric | counted for every section that looked wrong | counted only for sections the pass could judge; declines are reported as `skipped*` |

### 4.1 "In flight" is not the whole question

The first version of this fix asked only "is a claim running on this section right now?". The same
four arms were re-run against it, and they came back better but not clean:

| arm | oversold, Nov 9 campaign | oversold, after the in-flight gauge | repairs | `seatsBooked − rows` |
|---|---|---|---|---|
| v1b / ramp | 71 | **6** | 7 | −23 |
| v2a / ramp | 29 | **6** | 29 | −150 |
| v1 / ramp | 1 | **0** | 1 | −7 |
| v0 / ramp | 24 | 209 | 33 | −63 |

Six is an improvement and still disqualifying. V0's number is the control and is not evidence either
way: it oversells by construction, and its count scales with how slow the host is that day — 24, 209
and 42 across three runs of the same work. What does matter is its sign: with the gauge alone its
repairs left the counter **63 seats below** the rows, which is more oversell available on top of its
own race. In the v1 arm the sign is the tell: V1 writes the counter and the row inside one
transaction, so at rest they cannot differ — the only things that can separate them are a repair
and a *reader*. A repair did happen there, and its count can be short for a reason that has nothing
to do with latency being long:

```
T0      pass takes its count          rows = 49 (claim C has not committed)
T1      C commits                     seatsBooked 50, rows 50
T2      pass reaches C's section      nothing in flight; C finished 2 ms ago
T3      repair writes truth = 49      ← the count is now stale by one, in the same direction
```

C was in flight at `T0`, so the gauge could not have stopped the count. It is *not* in flight at
`T2`, so the gauge cannot stop the write either. The quiet window covers this only for 5 s — the
same assumption that had just failed. So the gauge is paired with a per-section **completion
counter**, snapshotted before the count: a repair is declined unless the section has been still
since — nothing running now, and nothing finished since the snapshot. That costs one map read per
pass and no lock.

### 4.2 The instrument had the same bug

The v1 arm also exposed a flaw in the harness that points the same way, and it is worth separating
because it makes the system look worse than it is. k6 stops at its own timeout; the server does not.
The read-back took the counters first and the rows second, so the 946 claims still committing after
the client gave up landed *between* the two reads and the counters looked low by 8 seats with
**zero** repairs — a state a transaction cannot leave behind, but a two-read comparison can
manufacture.

That is now a rule in the harness: quiesce (`seat_claims_in_flight` zero **and** the attempt counter
stable across a sample), stop the API, then read Mongo. See the campaign report, §4.4.

Three things stay as they were, deliberately:

- **The quiet window.** It is the only cross-process guard there is, and it still catches an
  insert delayed past the moment the count was read.
- **The compare-and-set.** With the settle check made synchronously before the write, a claim
  admitted in that instant cannot have its increment erased: its `$inc` moves `updatedAt`, and
  the CAS then matches nothing.
- **The boot pass**, which runs before the process serves a claim. The gauge is empty by
  construction there, and a crash leak is exactly what it exists to repair.

Raising a counter stays unconditional. It is the safe direction: a counter below the truth is
the guard being too permissive, so every extra count makes it stricter.

## 5. After the fix

The four ramp arms were re-run on the same dataset, the same harness and the same host, at the
campaign's default settings (30 s interval, 5 s window). The criterion was fixed before the run:
`oversold 0` on every arm that is meant to be correct, `repairs 0` on V1 (nothing in V1 can drift at
rest, so any repair there is the sweep inventing work), and `seatsBooked − rows = 0` everywhere.

| arm | Nov 9 — quiet window only | after the in-flight gauge | after settled-since |
|---|---|---|---|
| v1b / ramp | **71** oversold · 62 repairs | **6** · 7 repairs · net **−23** | **0** · 0 repairs · net **0** |
| v2a / ramp | **29** · 58 repairs | **6** · 29 repairs · net **−150** | **0** · 0 repairs · net **0** |
| v1 / ramp | **1** · 0 repairs | **0** · 1 repair · net **−7** | **0** · 0 repairs · net **0** |
| v0 / ramp (control) | 24 oversold | 209 (host variance) · net **−63** | 38 · net **+43** |

The final column is the campaign of 2026-11-11:

| arm | rows | created | oversold | drift | repairs | declined | p50 | p95 | p99 |
|---|---|---|---|---|---|---|---|---|---|
| v1 / ramp | 12 275 | 11 499 | 0 | 0 | 0 | 339 | 360 ms | 9 578 ms | 60 000 ms¹ |
| v1b / ramp | 13 089 | 13 089 | 0 | 0 | 0 | 249 | 3 056 ms | 5 813 ms | 6 001 ms |
| v2a / ramp | 13 495 | 13 495 | 0 | 0 | 0 | 19 | 26 ms | 2 704 ms | 2 763 ms |
| v0 / ramp | 13 502 | 13 502 | **38** | 43 | 2 | 94 | 7 ms | 2 810 ms | 2 910 ms |

¹ V1's ramp p99 is k6's own 60 s request cap, not server latency: 950 of 84 015 attempts were
abandoned by the client while the server finished them, which is why V1's 11 499 `created` is
smaller than its 12 275 rows. Both facts are the client giving up, not the server failing — no
5xx, zero oversell, and zero drift once the read-back waits for the drain.

Three things this table shows that prose cannot:

1. **V1b's `declined` count is the fix working.** 249 sections were left alone because none of them
   had been still since the pass took its count — a claim was either running on them or had
   finished after the count. Those sections were not repaired, and were not drift.
2. **The negative drift is gone from V0 too.** The control still oversells by its own read-check-write
   race (38 seats), but `net +43` means its counter is now *above* the rows, the safe direction. When
   the reconciler was manufacturing drift, V0's `net` was negative and its oversell was being
   amplified by the component meant to bound it.
3. **Repairs and oversell are no longer proportional.** Nov 9: 62 repairs, 62 drifted sections,
   71 oversold seats. Now: 0, 0, 0 — with 249 declines, so the sweep did run and did find sections it
   could not judge. It declined them instead of guessing.

## 6. What this does not fix

The gauge is per process, so a section claimed by *another* API instance looks idle here — which
it also did before this change. The quiet window remains the cross-process guard, and its
limitation is unchanged: a claim whose insert outlives `RECONCILE_QUIESCENCE_MS` in another
process can still be reclaimed early. Closing that needs a lease on the claim path (ADR-0003's
option A, which puts Redis on every V1b claim) or one writer per section. Neither is in this
build. The deployment runs a single API instance, and that is now a stated precondition of the
guarantee rather than an incidental detail.

## 7. Reproducing

On today's binary the arm is clean whatever the sweep settings: an aggressive sweep can only make
it decline more sections. That is the point — the failure in §2 needed the guard to be absent.

```bash
# the arm as it stands (expect: 0 repairs, 0 drift, 0 oversell, a few hundred declines)
CAMPAIGN_VERSIONS=v1b CAMPAIGN_PROFILES=ramp \
RECONCILE_INTERVAL_MS=2000 RECONCILE_QUIESCENCE_MS=200 pnpm --filter @seatlock/api campaign
```

The A/B in §2 was measured on the pre-fix binary. To reproduce it, build that commit in a worktree
rather than reverting the fix in place:

```bash
git worktree add ../seatlock-prefix 8bdf664^
# in that worktree: pnpm install && pnpm --filter @seatlock/api build, then
CAMPAIGN_VERSIONS=v1b CAMPAIGN_PROFILES=ramp \
RAMP_STAGES='[{"target":100,"duration":"5s"},{"target":2000,"duration":"20s"}]' \
RECONCILE_INTERVAL_MS=86400000 pnpm --filter @seatlock/api campaign   # sweeps off: 0/0/0
# and with RECONCILE_INTERVAL_MS=2000 RECONCILE_QUIESCENCE_MS=200:
#   repairs = drifted sections, and seatsBooked ends below the rows
```

The unit-level proof is in `test/reconciler.e2e-spec.ts`: *"leaves a section alone while a claim
is in flight, however stale its last write"* uses a section whose last write is 300 s old, so
the quiet window cannot be what saves it, and *"does not settle a section that finished a claim
after the count was taken"* covers the second window.
