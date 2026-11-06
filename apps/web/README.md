# @seatlock/web

The student-facing registration client. Next.js 15 App Router, server components for
first paint, one client component for everything that changes while you watch it.

```bash
pnpm --filter @seatlock/web dev     # http://localhost:3000
pnpm --filter @seatlock/web build
```

Needs the API on `:3001` (`pnpm --filter @seatlock/api start:dev`, or
`node dist/main.js` from `apps/api`). `GET /api/v1/health` is the quick check.

## What it does

| Route | |
|---|---|
| `/` | The catalogue. Live seat counts, filters, keyboard claim (`/`, `j`, `k`, `↵`). |
| `/sections/[id]` | One section: seat map, meetings, clash check, claim. |
| `/schedule` | The registered week on a real timetable grid. |
| `/login`, `/signup` | Session. The API writes httpOnly cookies through the proxy. |
| `/status` | What this process is running, what has been measured, what has not. |

## Two decisions worth knowing

**The API is proxied, not called cross-origin.** `next.config.ts` rewrites `/api/v1/*`
to `API_URL`. Session cookies are `httpOnly` and `sameSite=lax`, so a browser talking to
`:3001` directly is one deployment mistake away from dropping them. Through the rewrite
the cookie is first-party and the client uses relative URLs. `API_URL` defaults to
`http://localhost:3001`.

**Status codes are the interface.** A claim can fail four ways and none of them may look
alike:

| Code | Meaning on screen |
|---|---|
| `409` | The section is full. No seat was taken. |
| `503` | The seat gate cannot answer and this deployment sheds rather than guesses. |
| `401` | The token expired: refresh once, retry, and only then send the student to sign in. |
| `403` | The account is not a student. |

`apiFetch` in `lib/api.ts` owns the refresh-and-retry. A claim carries an idempotency key
that is kept per section and only dropped after a definite answer, so a retry after a
network failure cannot book twice.

## Deliberately absent

Waiting room, cart, countdown, and SSE. The first three are cut in `docs/PLAN.md` §11;
live counts poll every 5 s with an honest "updated Ns ago", and SSE waits until the
reconciler exists.
