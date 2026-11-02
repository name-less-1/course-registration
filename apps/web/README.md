# @seatlock/web

Next.js 15 front end. **Scaffold only** — the page currently renders the measured
state of the claim path and links to the API.

The UI slice (login → catalogue → register → my timetable) is deliberately scheduled
after V1b, so it is built against a claim contract that has stopped moving. Until
then this app exists to prove the workspace wiring: it imports `@seatlock/shared`
for the zod contracts, so the schemas cannot drift between API and UI.

```bash
pnpm --filter @seatlock/web dev     # http://localhost:3000
```

Requires the API on `:3001` (see the root [`README.md`](../../README.md)).
