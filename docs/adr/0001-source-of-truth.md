# ADR-0001: MongoDB is the source of truth; Redis is an admission budget

- **Status:** Accepted
- **Date:** 2026-11-02
- **Context:** We need real-time seat availability during a registration window with
  thundering-herd traffic (500+ concurrent requests per seat). Candidates: make Redis the
  authoritative counter (fast, but a flushed/lagging Redis corrupts the record), or make
  MongoDB authoritative and use Redis only to *gate admission*.

## Decision

1. `registrations` in MongoDB is the authoritative record. The official occupancy of a
   section is always `countDocuments({ sectionId, status: "active" })`.
2. Redis keys `seat:{sectionId}` hold an **admission budget** — a fast, local estimate of
   remaining capacity. They are treated as cache: flushable and rebuildable at any time.
3. Correctness (no oversell at commit) is enforced by MongoDB's unique partial index on
   `(studentId, sectionId)` plus the capacity guard / transaction — **never** by Redis alone.
4. The **reconciler** (BullMQ worker) rebuilds `seat:{sectionId}` from Mongo on boot and
   periodically, under a per-section lock so it does not race in-flight claims.

## Consequences

- Redis lies → the system is *temporarily* wrong about throughput but never about the record;
  convergence is bounded (reconciler interval T).
- The consistency model must be stated honestly: *"no oversell at commit; eventual convergence
  of the admission budget."* Convergence time is a measured metric (`reconcile_duration_seconds`,
  `reconcile_drift`), not a promise.
- V1b-style strategies (decrement seatsBooked then insert) inherit the same shape: compensation
  on failure + reconciliation on crash. This ADR is why that shape is acceptable for V2.
