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
measured as V2a/V2b) are implemented and measured. The campaign of 2026-11-11 is complete — 18 arms,
V0/V1/V1b/V2a, artifact in `load/results/campaign-2026-11-11T06-08-19-080Z/` (gitignored; the reports
cite it): zero oversell on every correct arm, V2a p99 2.8 s on a 2 000 claims/s ramp against V1b's
6.0 s and V1 pinned at k6's 60 s cap. The reconciler closes V1b's crash leak (boot + 30 s sweep —
ADR-0003) and was itself fixed on 2026-11-11: the quiet window was a time proxy, the ramp proved it
by overselling 71 seats on V1b, and a sweep now declines any section that has not been still since it
took its count (in-flight gauge + completion counter); see `docs/report/ramp-oversell.md`. Chaos #1
(repair in 3.2 s), #2 (retry returns the original row) and #3 (Redis stopped mid-flight: V2a stays up
inside capacity, V2b sheds) all pass; #3 also fixed `/health` hanging on a dead Redis. The web app
(catalogue, week grid, claim flow, admin-only `/status`) is built and covered by 22 Playwright tests
on desktop and mobile, and the visual remake landed on 2026-11-13 in five slices — a type/rhythm/colour
contract in `globals.css`, the shell, the week grid, catalogue + section, and status/auth/404/light
mode. Deployment is prepared but not live: `apps/api/Dockerfile` (build context = repo root),
`.dockerignore`, `docs/deploy.md` (click-by-click free-tier path: Vercel + Render + Atlas M0 +
Upstash, keep-warm monitor, demo-day ritual) and `pnpm --filter @seatlock/api demo:prep` (real
claims, so amber/full states exist; faked counters are undone by the reconciler). Next: the campaign
report with figures — by the user's request,
not yet. The invariant suite (`pnpm test:invariants`) is the gate for every version; it must never be
edited to pass.
