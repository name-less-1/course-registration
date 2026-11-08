# AGENTS.md   (in C:\code\course-registration\)

Read `docs/PLAN.md` first — it is the authoritative plan (it was the repo README before the
GitHub-facing one was added). Code comments and ADRs that say "PLAN §N" mean that document.

Project: SeatLock, P14 course registration, solo, ~4 weeks.
Non-negotiables: zero oversell, exactly-one-winner test, the reconciler,
and the V0/V1/V2 measurement campaign.
Don't add features that `docs/PLAN.md` §11 says to cut.
Stack is fixed: Next.js + NestJS + MongoDB RS + Redis + BullMQ.

Where things stand: V0 (control, oversells on purpose), V1 (transactional, zero oversell), V1b
(atomic guard, zero oversell, no transaction) and V2 (Redis Lua gate; `SEAT_FAIL_MODE=open|closed`,
measured as V2a/V2b) are implemented — see `docs/report/`. The reconciler closes V1b's crash leak
(boot + 30 s sweep, quiet window + CAS on decrements — ADR-0003) and chaos #1 measured the repair at
3.2 s. The web app (catalogue, week grid, claim flow, admin-only `/status`) is built and covered by
16 Playwright tests. Next: the V0/V1/V1b/V2 campaign on the current dataset, the Redis-outage fault
test that separates V2a from V2b, chaos #2/#3, ADR-0004, and the report. The invariant suite
(`pnpm test:invariants`) is the gate for every version; it must never be edited to pass.
