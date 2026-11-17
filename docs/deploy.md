# Deploying SeatLock (free tier, no card)

Four services, all on free plans, none requiring payment details:

| Piece | Where | Free plan | Why there |
|---|---|---|---|
| Web (Next 15) | Vercel Hobby | `*.vercel.app`, HTTPS | Next is what it is built for, and the domain gives the session cookies a real origin |
| API (Nest, Node 22) | Render, **Docker** | 512 MB, sleeps after ~15 min idle | It needs a long-lived process (see below) |
| MongoDB | Atlas **M0** | 512 MB, replica set | The replica set is not optional: V1 uses transactions |
| Redis | Upstash | 500k commands/month, TCP + TLS | V2's Lua gate needs `EVAL`, not a REST API |

## Why the API is not on Vercel

Three things in the API assume a process, not a request:

- the reconciler is an interval that fires every 60 s (a serverless function has no
  memory between invocations, so the repair loop would simply never run);
- Redis is a persistent connection that the gate's Lua scripts are sent over;
- mongoose connects once at boot and the connection is shared by every request.

Vercel would give each of those a lifecycle measured in seconds. So: **API on Render, web
on Vercel**, and the browser only ever talks to the Vercel origin — `/api/v1/*` is
rewritten to `API_URL` (see `apps/web/next.config.ts`), which keeps the session cookies
first-party and removes CORS from the list of things that can be wrong.

---

## Step 1 — Atlas M0 (≈10 min)

1. <https://cloud.mongodb.com> → create a project → **Create** a cluster → **M0 Free** →
   pick the region closest to your Render region (same continent is enough).
2. **Database Access** → *Add New Database User* → password authentication →
   username `seatlock`, generate a password, role **Read and write to any database**.
   Copy the password somewhere; it cannot be shown again.
3. **Network Access** → *Add IP Address* → **Allow access from anywhere** `0.0.0.0/0`.
   Render's egress addresses are not stable on the free plan, so an allow-list of them
   would break on the next deploy. The database is then exposed with password-only auth —
   acceptable for a course deployment, worth one sentence in the report.
4. **Connect** → *Drivers* → copy the `mongodb+srv://…` string and **add the database
   name to it**, because mongoose will otherwise happily create one called `test`:

   ```
   mongodb+srv://seatlock:<password>@cluster0.xxxxx.mongodb.net/seatlock?retryWrites=true&w=majority
   ```

   If the password contains `@ : / ? # [ ] %`, URL-encode it first.

## Step 2 — seed the deployed database (≈5 min, from your machine)

The seed drops every collection in that database, so run it once and re-run it never (it
would erase the demo prep from step 6).

PowerShell:

```powershell
$env:MONGO_URI='mongodb+srv://seatlock:<password>@cluster0.xxxxx.mongodb.net/seatlock?retryWrites=true&w=majority'
pnpm seed
```

Checkpoint — the seed prints:

```
Seed complete
  courses:       41
  sections:      201 (hot: …)
  users:         10003
  demo login:    student@seatlock.test / seatlock123
```

Demo accounts (all password `seatlock123`): `student@`, `registrar@`, `admin@seatlock.test`.
Load users: `student0…student9999@seatlock.test` / `password123` — the demo-prep script
uses these.

## Step 3 — Upstash (≈5 min)

1. <https://console.upstash.com> → **Create Database** → name `seatlock`, region near the
   Render region, TLS on.
2. Open the database → **Connect** → pick the **ioredis / node** tab and copy the URL. It
   looks like `rediss://default:<password>@<region>-<name>.upstash.io:6379`. The double
   `s` is the TLS part and ioredis needs it — the REST URL is a different thing and the
   gate cannot use it.
3. If the console offers an eviction policy for the free plan, leave it off. Eviction is
   not fatal (the gate reseeds a budget on demand and the reconciler repairs drift), but
   it makes `/status` flicker.

**Command budget.** The reconciler costs about 4 Redis commands per sweep (one `mget`
plus the lease SET/GET/DEL). At 30 s that is ≈11.5k/day ≈ 350k/month, which fits inside
the free plan's 500k/month but spends 70% of it before a single claim; at **60 s it is
≈5.8k/day ≈ 175k/month**, which is why the deployed interval is
`RECONCILE_INTERVAL_MS=60000`. Same code, same guarantee, half the commands.

## Step 4 — Render (≈20 min, the build is the slow part)

1. <https://dashboard.render.com> → **New +** → **Web Service** → connect the GitHub repo.
2. Fill it in exactly like this:

   | Field | Value |
   |---|---|
   | Name | `seatlock-api` |
   | Language | **Docker** |
   | Branch | `master` |
   | Dockerfile Path | `apps/api/Dockerfile` |
   | Docker Build Context Directory | `.` (the repo root) — if the field is not shown, the context defaults to the repo root, which is what we need |
   | Instance Type | **Free** |
   | Health Check Path | `/api/v1/health` |

   The build context is the one setting that is easy to get wrong: the image needs the
   workspace (`pnpm-lock.yaml`, `packages/shared`), not just `apps/api`. If the context is
   left at `apps/api`, the build fails on `COPY pnpm-lock.yaml`.

3. **Environment** → add these (Render injects `PORT` itself):

   ```
   NODE_ENV=production
   MONGO_URI=mongodb+srv://seatlock:<password>@cluster0.xxxxx.mongodb.net/seatlock?retryWrites=true&w=majority
   REDIS_URL=rediss://default:<password>@<region>-<name>.upstash.io:6379
   JWT_ACCESS_SECRET=<32 random bytes, hex>
   JWT_REFRESH_SECRET=<different 32 random bytes, hex>
   WEB_ORIGIN=https://<project>.vercel.app
   SEAT_STRATEGY=v2
   SEAT_FAIL_MODE=open
   RECONCILE_INTERVAL_MS=60000
   ```

   Generate the two secrets locally with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   The defaults in `apps/api/src/config/env.ts` (`dev-access-secret`) must never be what a
   deployed instance signs tokens with.

   `SEAT_STRATEGY=v2` + `SEAT_FAIL_MODE=open` **is** V2a: the Redis Lua gate is live, and
   if Redis hiccups the claim falls through to V1b's atomic guard underneath rather than
   being refused. Zero oversell holds either way.

   `WEB_ORIGIN` is the Vercel domain from step 5 — set it after that deploy and let Render
   restart. It only matters for direct cross-origin calls; the browser normally reaches the
   API through the rewrite, same-origin.

4. **Create Web Service**. First build ≈6–10 min (it installs the workspace, builds
   `@seatlock/shared`, then the API).

5. Checkpoint:

   ```
   https://seatlock-api.onrender.com/api/v1/health
   ```

   ```json
   {
     "status": "ok",
     "mongo": "ok",
     "redis": "ok",
     "strategy": "v2",
     "gate": { "mode": "open", "state": "active" },
     "reconcile": { "intervalMs": 60000, "last": { "mode": "sweep", … } }
   }
   ```

   `mongo` or `redis` showing `error: …` is a credentials/network problem — see
   Troubleshooting. `reconcile.last` is filled by the boot sweep within a few seconds of
   starting; after that the interval re-runs it every 60 s.

## Step 5 — Vercel (≈10 min)

1. <https://vercel.com/new> → import the same repo.
2. Settings, exactly:

   | Field | Value |
   |---|---|
   | Framework Preset | Next.js (auto-detected) |
   | Root Directory | `apps/web` |
   | Build Command | `pnpm --filter @seatlock/shared build && pnpm build` |
   | Install Command | leave default (`pnpm install`) |
   | Output Directory | leave default (`.next`) |

   The custom build command exists for one reason: `packages/shared` resolves through
   `main: ./dist/index.js`, and `dist/` is gitignored. Without building the shared package
   first, `next build` fails to resolve `@seatlock/shared`. If Vercel shows a toggle named
   **Include source files outside of the Root Directory in the Build Step**, turn it on —
   that is how `packages/shared` reaches the build. (If the build still cannot find
   `packages/shared`, clear the Root Directory, set the build command to
   `pnpm --filter @seatlock/shared build && pnpm --filter @seatlock/web build`, and set the
   Output Directory to `apps/web/.next`.)

3. **Environment Variables** → `API_URL` = `https://seatlock-api.onrender.com` (no
   trailing slash), applied to Production. `next.config.ts` reads it to build the
   `/api/v1/*` rewrite, so it must be set **before** the first build. Changing it later
   needs a redeploy, not just a restart.
4. **Deploy**. Then go back to Render and set `WEB_ORIGIN` to the `https://…vercel.app`
   domain Vercel gave you.

## Step 6 — smoke test (this is the step that catches the one real risk)

Open an **incognito** window at the Vercel URL. Do these in order; each one isolates a
different failure:

1. **Sign in** as `student@seatlock.test` / `seatlock123`.
   → DevTools → Application → Cookies → the Vercel origin. You need **both**
   `access_token` and `refresh_token`, each `HttpOnly` + `Secure`.
   *Both cookies come from one response through the rewrite.* If only one arrives, the
   proxy merged the two `Set-Cookie` headers — see Appendix A.
2. **Reload.** The header still shows the address. If it doesn't, the cookie was set but
   not sent back (path/domain), or it never arrived (step 1).
3. **Claim a seat** on an open section. The button becomes *Registered*, then reload: it
   is still registered. This exercises write → read on the real database.
4. **`/status` as a student** → not reachable (intended, admin-only). **Sign in as
   `admin@seatlock.test`** → `/status` loads with strategy `v2`, drift 0, and the last
   reconcile pass.
5. Open the API directly: `…/api/v1/sections` returns JSON. If that works but the app
   shows *Unreachable*, the rewrite or `API_URL` is the problem, not the API.

## Step 7 — keep-warm monitor (5 min)

Render's free plan sleeps after ~15 min of no traffic; a cold start is 30–50 s, which is
longer than Vercel's function timeout and would render *Unreachable* mid-demo.

1. <https://uptimerobot.com> (free account) → **Add New Monitor** → type **HTTP(s)**.
2. URL: `https://seatlock-api.onrender.com/api/v1/health`
3. Interval: **5 minutes**. Alert contacts: yourself.

Point it at the **API**, not the Vercel URL: Vercel is never asleep, and pinging it warms
nothing. `/api/v1/health` is the right target because it pings Mongo and Redis too, so a
ping also proves the whole dependency chain is alive. 288 pings/day is nothing against the
Upstash budget.

Render's free plan gives 750 instance-hours per month; one always-awake service is about
730. This only works while the API is the **only** free service you keep warm — a second
always-on service would exceed the allowance and both would start being suspended.

A cold start still happens once after any deploy, so deploy at least 20 minutes before you
need it and let the monitor take the first hit.

## Step 8 — demo prep (5 min, after the smoke test passes)

A fresh seed has 13,493 of 13,496 seats free: green everywhere, never amber, never red,
and no way to reach the `Full` claim path live. The counters cannot be faked — the
reconciler rebuilds `seatsBooked` from `registrations` on every sweep and would repair a
hand-written value back to green. So the prep claims real seats:

```powershell
pnpm --filter @seatlock/api demo:prep -- --base https://seatlock-api.onrender.com
```

Defaults: fill **2** sections to full and leave **1** with **2** seats, using the smallest
sections available (a 20-seat section is 20 claims, not 120) and one section per course.
Flags: `--full N`, `--low N`, `--low-seats N`, `--course CS201`, `--from N` (resume after an
interruption), `--password`, `--email "student{i}@…"`. Expect 1–2 minutes on the free
instance: every seat is a login (bcrypt) plus a claim plus a read-back.

It prints the final state and the `/sections/<id>` paths to open during the demo:

```
final state
  FULL  CS201 Mon/Wed 09:00-10:30   24/24 booked, 0 available
  FULL  MA102 Tue/Thu 11:00-12:30   21/21 booked, 0 available
  few   PH101 Wed 16:00-18:00       22/24 booked, 2 available
```

**Re-running the seed erases this** — the seed drops every collection. Order is always:
seed → deploy checks → demo prep.

## Appendix A — if `Set-Cookie` does not survive the rewrite

Symptom: login returns 200, the page renders as signed-in for one request, then every
subsequent request is anonymous (`/auth/me` → 401).

The API sets two cookies in one response; some proxies fold them into a single
comma-joined header, which browsers read as one malformed cookie. The fix is a Route
Handler that forwards the upstream response verbatim — no auth logic changes:

```ts
// apps/web/src/app/api/v1/[...path]/route.ts
import type { NextRequest } from "next/server";

const API = process.env.API_URL ?? "http://localhost:3001";

async function forward(req: NextRequest, path: string[]) {
  const url = `${API}/api/v1/${path.join("/")}${req.nextUrl.search}`;
  const upstream = await fetch(url, {
    method: req.method,
    headers: {
      cookie: req.headers.get("cookie") ?? "",
      "content-type": req.headers.get("content-type") ?? "application/json",
    },
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text(),
    redirect: "manual",
  });

  // Every Set-Cookie header is re-emitted separately; a merged one is the bug.
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (name.toLowerCase() !== "set-cookie") headers.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) {
    headers.append("set-cookie", cookie);
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

export {
  forward as GET,
  forward as POST,
  forward as PATCH,
  forward as PUT,
  forward as DELETE,
};
```

Route handlers take precedence over default rewrites, so adding this file is all it takes;
the rewrite in `next.config.ts` can stay for everything the handler does not cover.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Render build fails on `COPY pnpm-lock.yaml` | build context is `apps/api` | set Docker Build Context Directory to `.` |
| Render build fails resolving `@seatlock/shared` | shared was not built | the Dockerfile builds it first; check the build log for the `shared` step |
| Vercel build: `@seatlock/shared` not found | shared `dist/` missing | the build command must run `pnpm --filter @seatlock/shared build` first |
| Health shows `mongo: error: …Server selection timed out` | Atlas network access list | add `0.0.0.0/0` |
| Health shows `redis: error: …` | REST URL instead of TCP/TLS URL | use `rediss://…:6379` from the ioredis tab |
| App renders *Unreachable* but the API URL works | `API_URL` wrong, or set after the build | fix the variable, redeploy the web app |
| Login appears to work, then every request is 401 | cookies dropped by the proxy | Appendix A |
| `/status` 404 for a student | admin-only by design | sign in as `admin@seatlock.test` |
| Claims take 30–50 s, then work | Render free instance was asleep | check the monitor; cold start after a deploy is expected |
| `/status` says the gate is `bypassed` | Upstash quota or connection lost | rent is not paid to Upstash; V2a fails open and V1b still guarantees zero oversell |
| `reconcile.last` stays `null` | interval longer than expected, or the process restarted | wait one interval; the boot sweep should appear immediately |

## Demo day, T-20 minutes

1. Open `…/api/v1/health` — `status: ok`, `strategy: v2`, `gate.state: active`.
2. Open the demo sections from step 8 — one red, one amber.
3. Sign in as the student account in **one** window, no other tabs polling.
4. Run the sequence: hover a row (ghost lands in the week grid) → hover a clashing
   section (amber ghost) → claim the open section (count ticks, block appears, button says
   *Registered*) → open the full one (`Full`, refused, no seat taken) → arrow keys through
   the timetable → toggle light mode → `/status` as admin.
5. Confirm the monitor pinged less than 15 minutes ago.

If the API went to sleep: open the health URL first and wait for it to answer, then start.
Talking for 30 seconds while the instance wakes up is recoverable; clicking into an
*Unreachable* page in front of the audience is not.
