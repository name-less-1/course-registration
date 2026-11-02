# AGENTS.md   (in C:\code\course-registration\)

Read `docs/PLAN.md` first — it is the authoritative plan (it was the repo README before the
GitHub-facing one was added). Code comments and ADRs that say "README §N" mean that document.

Project: SeatLock, P14 course registration, solo, ~4 weeks.
Non-negotiables: zero oversell, exactly-one-winner test, the reconciler,
and the V0/V1/V2 measurement campaign.
Don't add features that `docs/PLAN.md` §11 says to cut.
Stack is fixed: Next.js + NestJS + MongoDB RS + Redis + BullMQ.

Where things stand: V0 (control, oversells on purpose) and V1 (transactional, zero oversell) are
implemented and gated — see `docs/report/v0-gate.md` and `docs/report/v1-gate.md`. Next: ADR-0002,
V1b, then V2 + the reconciler. The invariant suite (`pnpm test:invariants`) is the gate for every
version; it must never be edited to pass.
