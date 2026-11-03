# AGENTS.md   (in C:\code\course-registration\)

Read `docs/PLAN.md` first — it is the authoritative plan (it was the repo README before the
GitHub-facing one was added). Code comments and ADRs that say "PLAN §N" mean that document.

Project: SeatLock, P14 course registration, solo, ~4 weeks.
Non-negotiables: zero oversell, exactly-one-winner test, the reconciler,
and the V0/V1/V2 measurement campaign.
Don't add features that `docs/PLAN.md` §11 says to cut.
Stack is fixed: Next.js + NestJS + MongoDB RS + Redis + BullMQ.

Where things stand: V0 (control, oversells on purpose), V1 (transactional, zero oversell) and V1b
(atomic guard, zero oversell, no transaction) are implemented and gated — see `docs/report/`. V1b's
crash-safety is **unproven until the reconciler exists**: it leaks a seat if the process dies between
the guard and the insert, and that leak is only closed by reconciliation (ADR-0002). Next: V2 + the
reconciler, then chaos #1. The invariant suite (`pnpm test:invariants`) is the gate for every
version; it must never be edited to pass.
