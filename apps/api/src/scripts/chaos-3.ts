/**
 * Chaos #3 (PLAN §8) — Redis goes away, then comes back. Two things are measured, and the
 * second one is the reason the test exists:
 *
 *   1. the fork between the two fail modes, which is invisible while Redis is healthy;
 *   2. the recovery: the gate's budget is rebuilt from `registrations`, not from whatever
 *      Redis happened to be holding when it died.
 *
 * Both modes pass the invariant suite with Redis healthy, because the gate is not on the
 * critical path when it works. The difference only exists while Redis is gone:
 *
 *   SEAT_FAIL_MODE=open   (V2a) — bypass, fall through to V1b. Seats keep selling at
 *                                 V1b's throughput and V1b's correctness: the gate cannot
 *                                 deny a seat that exists or grant one that does not.
 *   SEAT_FAIL_MODE=closed (V2b) — shed with 503. Registration is down, loudly, and nothing
 *                                 is written.
 *
 * That is the whole claim, and it is easy to assert in the flattering direction by accident:
 * "claims still succeeded" is true both for a bypass and for a gate that never noticed the
 * outage. So every assertion here is anchored to something the outage caused:
 *
 *   - `/health` must report the gate as bypassed/shedding before a single claim is fired,
 *     and the Redis socket in that payload must be an error — the outage is observed, not
 *     assumed;
 *   - the outcome mix must be exactly the one the mode promises (3 created + 2 conflicts
 *     for open, 5 × 503 for closed) with zero "other";
 *   - `redis_claims_total{result=...}` must carry the degraded decision, which a claim that
 *     quietly used a healthy gate cannot produce;
 *   - Mongo is read back directly: rows, `seatsBooked`, capacity. k6-style counters are not
 *     allowed to be the evidence.
 *
 * Then Redis comes back and the recovery is measured the same way, because "the gate was
 * bypassed" is only acceptable if the gate returns. A full section must stay full (the
 * budget is stale-high after a bypass, so the first admitted claim has to be squeezed down
 * by `close()` or by the cold-key reseed), and a section that sold nothing must resume
 * selling exactly its remaining capacity.
 *
 *   docker compose -f infra/docker-compose.yml up -d      # redis must start healthy
 *   pnpm --filter @seatlock/api build
 *   pnpm --filter @seatlock/api chaos:3
 *
 * The script stops and restarts the `seatlock-redis` container itself, so it takes the whole
 * stack's cache down for its duration. It always restores it, including on failure. Uses
 * CHAOS_PORT (default 3012) so a running dev API is untouched.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MongoClient, ObjectId, type Db } from "mongodb";
import Redis from "ioredis";

const PORT = Number(process.env.CHAOS_PORT ?? 3012);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const REDIS_CONTAINER = process.env.REDIS_CONTAINER ?? "seatlock-redis";
const API_DIR = process.cwd();
const PASSWORD = "chaos3-password-123";
const CAPACITY = 3;
const OUTAGE_CLAIMERS = 5;
/**
 * Equals capacity: closed mode sold nothing during the outage, so recovery has to sell the
 * whole section, and open mode (already full) expects every one of them to be refused.
 */
const RECOVERY_CLAIMERS = CAPACITY;

type Mode = "open" | "closed";

function log(line: string) {
  // eslint-disable-next-line no-console
  console.log(line);
}

function ok(line: string) {
  log(`  ok   ${line}`);
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// The API process, owned by this script
// ---------------------------------------------------------------------------

interface Api {
  child: ChildProcess;
  output: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startApi(mode: Mode): Api {
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: API_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      SEAT_STRATEGY: "v2",
      SEAT_FAIL_MODE: mode,
      // The boot pass seeds the budget for every section, including this fixture. Keeping
      // the sweep out of the window makes the outage the only thing acting on Redis.
      RECONCILE_INTERVAL_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const output: string[] = [];
  const collect = (chunk: Buffer) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line.trim()) output.push(line);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.on("exit", (code, signal) => resolve({ code, signal })),
  );

  return { child, output, exited };
}

async function waitForHealth(api: Api, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (api.child.exitCode !== null) {
      throw new Error(
        `API exited before becoming healthy (code ${api.child.exitCode}):\n${api.output
          .slice(-12)
          .join("\n")}`,
      );
    }
    try {
      const response = await fetch(`${BASE}/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        const health = (await response.json()) as { status?: string };
        if (health.status === "ok") return;
      }
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  throw new Error(
    `API did not become healthy within ${timeoutMs}ms:\n${api.output.slice(-12).join("\n")}`,
  );
}

async function stopApi(api: Api): Promise<void> {
  if (api.child.exitCode !== null) return;
  api.child.kill();
  await Promise.race([api.exited, sleep(5_000)]);
}

// ---------------------------------------------------------------------------
// Drain and restore Redis
// ---------------------------------------------------------------------------

function docker(...args: string[]): string {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    // `docker stop` waits out the container's stop signal; 30 s is generous but finite, and
    // a wedged daemon must fail the test rather than hang it.
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  return result.stdout.trim();
}

function redisRunning(): boolean {
  return docker("inspect", "-f", "{{.State.Running}}", REDIS_CONTAINER) === "true";
}

function stopRedis(): void {
  log(`  ..   docker stop ${REDIS_CONTAINER}`);
  docker("stop", REDIS_CONTAINER);
  check(!redisRunning(), `${REDIS_CONTAINER} is stopped`);
}

/** Restart and wait until it actually answers; `docker start` returning is not enough. */
async function startRedis(redis: Redis, timeoutMs: number): Promise<number> {
  const startedAt = Date.now();
  docker("start", REDIS_CONTAINER);
  let last = "no attempt";
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if ((await redis.ping()) === "PONG") return Date.now() - startedAt;
    } catch (err) {
      last = (err as Error).message;
    }
    await sleep(200);
  }
  throw new Error(`${REDIS_CONTAINER} did not answer within ${timeoutMs}ms (${last})`);
}

// ---------------------------------------------------------------------------
// Health and metrics — the observer's view, not the app's
// ---------------------------------------------------------------------------

interface Health {
  status: string;
  redis: string;
  gate: { mode: string; state: string } | string;
}

async function readHealth(timeoutMs = 10_000): Promise<Health> {
  const response = await fetch(`${BASE}/health`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  return (await response.json()) as Health;
}

/**
 * Wait until `/health` says the gate is in the state the test expects. During an outage,
 * Redis reporting an error is necessary but not sufficient — the gate could still be trying,
 * and a claim fired into that window would race the transition instead of measuring it. On
 * recovery the same function is used, because "reconnected" and "serving admissions" are
 * not the same claim either.
 */
async function waitForGateState(
  expected: "bypassed" | "shedding" | "active",
  timeoutMs: number,
): Promise<Health> {
  const startedAt = Date.now();
  let last: Health | string = "no attempt";
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const health = await readHealth();
      last = health;
      const state = typeof health.gate === "object" ? health.gate.state : null;
      const redisAgrees =
        expected === "active" ? health.redis === "ok" : health.redis !== "ok";
      if (state === expected && redisAgrees) return health;
    } catch (err) {
      last = (err as Error).message;
    }
    await sleep(200);
  }
  throw new Error(
    `gate never reported ${expected} within ${timeoutMs}ms (last: ${JSON.stringify(last)})`,
  );
}

async function scrapeMetrics(): Promise<string> {
  const response = await fetch(`${BASE}/metrics`);
  check(response.ok, `/metrics answered ${response.status}`);
  return await response.text();
}

/** Read one counter by name and exact label set; 0 when the series does not exist yet. */
function metric(text: string, name: string, labels: Record<string, string>): number {
  const wanted = Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .sort()
    .join(",");
  for (const line of text.split("\n")) {
    const match = line.match(/^([a-zA-Z0-9_:]+)(?:\{(.*)\})?\s+([0-9.e+-]+)$/);
    if (!match || match[1] !== name) continue;
    const got = (match[2] ?? "")
      .split(",")
      .filter(Boolean)
      .map((pair) => pair.trim())
      .sort()
      .join(",");
    if (got === wanted) return Number(match[3]);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Fixture {
  courseId: ObjectId;
  sectionId: ObjectId;
  emails: string[];
}

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase();
}

async function makeSection(db: Db, capacity: number): Promise<Fixture> {
  const now = new Date();
  const term = await db.collection("terms").findOne(
    {
      registrationOpensAt: { $lte: now },
      registrationClosesAt: { $gte: now },
    },
    { sort: { registrationClosesAt: -1 } },
  );
  check(Boolean(term), "an open term exists (run `pnpm seed`)");

  const tag = suffix();
  const course = await db.collection("courses").insertOne({
    code: `CHAOS3${tag}`,
    title: `Chaos 3 fixture ${tag}`,
    credits: 3,
    department: "Computer Science",
    createdAt: now,
    updatedAt: now,
  });
  const section = await db.collection("sections").insertOne({
    courseId: course.insertedId,
    termId: term!._id,
    instructor: "Dr. Chaos",
    schedule: { days: ["Fri"], start: "11:00", end: "12:00", room: "CHAOS" },
    capacity,
    seatsBooked: 0,
    hot: false,
    createdAt: now,
    updatedAt: now,
  });

  return { courseId: course.insertedId, sectionId: section.insertedId, emails: [] };
}

async function makeStudent(fixture: Fixture, label: string): Promise<string> {
  const email = `chaos3-${label}-${suffix()}@seatlock.test`.toLowerCase();
  const response = await fetch(`${BASE}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  check(response.status === 201, `signup ${email} returned ${response.status}`);
  fixture.emails.push(email);

  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("access_token="));
  check(Boolean(cookie), "signup set an access_token cookie");
  return cookie!.split(";")[0];
}

async function claim(
  cookie: string,
  sectionId: string,
): Promise<{ status: number }> {
  const response = await fetch(`${BASE}/registrations`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ sectionId, idempotencyKey: crypto.randomUUID() }),
  });
  // Drain the body so the socket is reusable; the status is the evidence, not the payload.
  await response.text().catch(() => "");
  return { status: response.status };
}

async function cleanup(db: Db, fixture: Fixture, redis: Redis): Promise<void> {
  await db.collection("registrations").deleteMany({ sectionId: fixture.sectionId });
  await db.collection("sections").deleteOne({ _id: fixture.sectionId });
  await db.collection("courses").deleteOne({ _id: fixture.courseId });
  if (fixture.emails.length > 0) {
    await db.collection("users").deleteMany({ email: { $in: fixture.emails } });
  }
  const id = String(fixture.sectionId);
  try {
    await redis.del(`seatlock:seat:${id}`, `seatlock:seat:capacity:${id}`);
  } catch {
    // Redis may still be starting up in a failure path; the keys die with the container.
  }
}

async function observe(db: Db, sectionId: ObjectId) {
  const section = await db
    .collection("sections")
    .findOne(
      { _id: sectionId },
      { projection: { capacity: 1, seatsBooked: 1 } },
    );
  const rows = await db
    .collection("registrations")
    .countDocuments({ sectionId, status: "active" });
  return {
    rows,
    seatsBooked: section?.seatsBooked ?? -1,
    capacity: section?.capacity ?? -1,
  };
}

// ---------------------------------------------------------------------------
// One fail mode, from healthy Redis to a full section and back
// ---------------------------------------------------------------------------

function tally(results: { status: number }[]) {
  return {
    created: results.filter((result) => result.status === 201).length,
    conflict: results.filter((result) => result.status === 409).length,
    shed: results.filter((result) => result.status === 503).length,
    other: results.filter(
      (result) => ![201, 409, 503].includes(result.status),
    ).length,
  };
}

async function runMode(mode: Mode, db: Db, redis: Redis): Promise<void> {
  const label = mode === "open" ? "V2a (fail-open)" : "V2b (fail-closed)";
  log(`\n=== ${label}: Redis goes away mid-flight ===`);

  const fixture = await makeSection(db, CAPACITY);
  const sectionId = String(fixture.sectionId);
  const api = startApi(mode);
  let redisWasStopped = false;

  try {
    await waitForHealth(api, 30_000);
    ok(`API up, SEAT_FAIL_MODE=${mode}`);

    // The boot pass seeds every budget, so the outage starts from a budget the gate has,
    // not from the cold-key path the recovery is meant to exercise.
    const seeded = await redis.get(`seatlock:seat:${sectionId}`);
    check(seeded === String(CAPACITY), `budget seeded at ${CAPACITY} (got ${seeded})`);
    ok(`gate budget seeded: ${seeded}/${CAPACITY}`);

    const outageCookies = await Promise.all(
      Array.from({ length: OUTAGE_CLAIMERS }, (_, index) =>
        makeStudent(fixture, `outage-${index}`),
      ),
    );
    const recoveryCookies = await Promise.all(
      Array.from({ length: RECOVERY_CLAIMERS }, (_, index) =>
        makeStudent(fixture, `recovery-${index}`),
      ),
    );
    ok(`${OUTAGE_CLAIMERS} outage claimants and ${RECOVERY_CLAIMERS} recovery claimants signed up`);

    // --- the outage ---------------------------------------------------------
    stopRedis();
    redisWasStopped = true;

    const expectedState = mode === "open" ? "bypassed" : "shedding";
    const down = await waitForGateState(expectedState, 30_000);
    log(`  health during outage: redis=${JSON.stringify(down.redis)} gate=${JSON.stringify(down.gate)}`);
    ok(`the outage is visible from outside before any claim is fired`);

    const results = await Promise.all(
      outageCookies.map((cookie) => claim(cookie, sectionId)),
    );
    const outage = tally(results);
    log(
      `  outage claims: created=${outage.created} conflict=${outage.conflict} ` +
        `shed=${outage.shed} other=${outage.other}`,
    );
    check(outage.other === 0, "no unexpected responses during the outage");

    const afterOutage = await observe(db, fixture.sectionId);
    const metrics = await scrapeMetrics();

    if (mode === "open") {
      // V2a: the gate is gone and the claims are answered by V1b, which still cannot
      // oversell. Capacity is the ceiling, not the offering.
      check(
        outage.created === CAPACITY,
        `exactly ${CAPACITY} claims still sold (got ${outage.created})`,
      );
      check(
        outage.conflict === OUTAGE_CLAIMERS - CAPACITY,
        `${OUTAGE_CLAIMERS - CAPACITY} claims refused as full (got ${outage.conflict})`,
      );
      check(outage.shed === 0, "fail-open sheds nothing");
      check(
        metric(metrics, "redis_claims_total", { result: "bypassed" }) >=
          OUTAGE_CLAIMERS,
        "every outage claim is counted as a bypassed gate",
      );
      check(
        metric(metrics, "redis_claims_total", { result: "unavailable" }) === 0,
        "fail-open never reports the gate as unavailable",
      );
      check(
        metric(metrics, "registration_attempts_total", { result: "shed" }) === 0,
        "fail-open sheds nothing, per the attempt counter",
      );
      check(afterOutage.rows === CAPACITY, `exactly ${CAPACITY} rows written`);
      check(afterOutage.seatsBooked === afterOutage.rows, "counter and rows agree");
      ok("registration stayed up on V1b's guarantee: capacity seats, no oversell");
    } else {
      // V2b: refusing to guess. Nothing is written, nothing is half-written.
      check(outage.created === 0, `no claim was accepted (got ${outage.created})`);
      check(
        outage.shed === OUTAGE_CLAIMERS,
        `all ${OUTAGE_CLAIMERS} claims were shed with 503 (got ${outage.shed})`,
      );
      check(outage.conflict === 0, "an outage is not reported as a full section");
      check(
        metric(metrics, "redis_claims_total", { result: "unavailable" }) >=
          OUTAGE_CLAIMERS,
        "every outage claim is counted as an unavailable gate",
      );
      check(
        metric(metrics, "registration_attempts_total", { result: "shed" }) >=
          OUTAGE_CLAIMERS,
        "shed claims are counted as shed, not as conflicts or errors",
      );
      check(
        metric(metrics, "registration_attempts_total", { result: "created" }) === 0,
        "no seat was sold with the gate down",
      );
      check(afterOutage.rows === 0, "no rows written with the gate down");
      check(afterOutage.seatsBooked === 0, "no seat held with the gate down");
      ok("registration is down, and says so: 503 on every claim, zero writes");
    }

    // --- recovery -----------------------------------------------------------
    const reconnectMs = await startRedis(redis, 30_000);
    redisWasStopped = false;
    ok(`${REDIS_CONTAINER} answers again after ${reconnectMs}ms`);

    const up = await waitForGateState("active", 30_000);
    log(`  health after restart: redis=${JSON.stringify(up.redis)} gate=${JSON.stringify(up.gate)}`);
    ok("the gate is serving admissions again, not just connected");

    const retryResults = await Promise.all(
      recoveryCookies.map((cookie) => claim(cookie, sectionId)),
    );
    const retry = tally(retryResults);

    if (mode === "open") {
      // The section sold out while the gate was bypassed, so the gate's budget is stale-high
      // (Redis runs without AOF, but a container stop saves an RDB, so the pre-outage budget
      // can survive as well). A *parallel* burst can therefore be admitted by the gate and
      // refused by the guard - correct, but that proves the guard, not the gate. What has to
      // be true as well is that the gate converges: the refused claims squeeze the budget to
      // the truth, and a later claim is then refused by the gate itself.
      check(retry.created === 0, `a full section stays full (got ${retry.created} created)`);
      check(retry.other === 0, "no 5xx once Redis is back");
      check(retry.shed === 0, "no shed claims once Redis is back");
      check(retry.conflict === retryResults.length, "every recovery claim is a 409");

      const budgetAfterBurst = await budgetOf(redis, sectionId);
      check(
        budgetAfterBurst === "null" || Number(budgetAfterBurst) <= 0,
        `the budget is squeezed to zero, not left stale-high (got ${budgetAfterBurst})`,
      );

      const rejectsBefore = metric(await scrapeMetrics(), "redis_claims_total", {
        result: "rejected",
      });
      const probe = await claim(await makeStudent(fixture, "probe"), sectionId);
      check(probe.status === 409, `a later claim is refused (got ${probe.status})`);
      const rejectsAfter = metric(await scrapeMetrics(), "redis_claims_total", {
        result: "rejected",
      });
      check(
        rejectsAfter > rejectsBefore,
        "the gate itself refuses once the burst has squeezed it",
      );
    } else {
      check(
        retry.created === RECOVERY_CLAIMERS,
        `the section resumes selling: ${RECOVERY_CLAIMERS} created (got ${retry.created})`,
      );
      check(retry.other === 0, "no 5xx once Redis is back");
      check(retry.shed === 0, "no shed claims once Redis is back");

      const overflow = await claim(
        (await makeStudent(fixture, "overflow")),
        sectionId,
      );
      check(overflow.status === 409, `the section is full again (got ${overflow.status})`);
    }

    const final = await observe(db, fixture.sectionId);
    log(
      `  final: rows=${final.rows} seatsBooked=${final.seatsBooked} ` +
        `capacity=${final.capacity} budget=${await budgetOf(redis, sectionId)}`,
    );
    check(final.rows <= final.capacity, "no oversell after recovery");
    check(final.seatsBooked === final.rows, "counter and rows agree after recovery");
    check(final.rows === CAPACITY, `exactly ${CAPACITY} seats sold in total`);
    ok(`${label} survived the outage and recovered`);
  } finally {
    await stopApi(api);
    if (redisWasStopped || !redisRunning()) {
      log("  ..   restoring Redis after the test");
      try {
        docker("start", REDIS_CONTAINER);
      } catch (err) {
        log(`  !!   could not start ${REDIS_CONTAINER}: ${(err as Error).message}`);
      }
    }
    await cleanup(db, fixture, redis);
  }
}

async function budgetOf(redis: Redis, sectionId: string): Promise<string> {
  try {
    return String(await redis.get(`seatlock:seat:${sectionId}`));
  } catch {
    return "(unavailable)";
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!existsSync(join(API_DIR, "dist", "main.js"))) {
    throw new Error("dist/main.js is missing - run `pnpm --filter @seatlock/api build`");
  }
  check(
    redisRunning(),
    `${REDIS_CONTAINER} is running - this test stops it, so it needs it to start`,
  );

  // Any other API on the stack would keep claiming against the same Mongo while Redis is
  // down, and its traffic would be attributed to whichever mode is under test.
  for (const port of [3000, 3001, 3010, 3011]) {
    const running = await fetch(`http://127.0.0.1:${port}/api/v1/health`)
      .then((response) => response.ok)
      .catch(() => false);
    if (running) {
      throw new Error(`an API is already listening on :${port} - stop it first`);
    }
  }

  const mongo = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await mongo.connect();
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });

  try {
    const db = mongo.db();
    await db.admin().command({ ping: 1 });
    check((await redis.ping()) === "PONG", "Redis answers");

    for (const mode of ["open", "closed"] as const) {
      await runMode(mode, db, redis);
    }

    log(
      "\nchaos #3 passed: fail-open degrades to V1b, fail-closed sheds, " +
        "and both recover without overselling",
    );
  } finally {
    redis.disconnect();
    await mongo.close();
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`\nchaos #3 FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});
