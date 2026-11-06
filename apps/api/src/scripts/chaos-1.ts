/**
 * Chaos #1 (PLAN §8) — kill the API mid-claim, then prove three things:
 *
 *   1. the kill leaves a *pessimistic* leak: a seat counted with no row behind it, never
 *      the other way round;
 *   2. the reconciler closes it, and the evidence comes from `reconcile_*`, not from
 *      the section merely looking right afterwards;
 *   3. registration still cannot oversell after the repair: capacity seats, capacity+2
 *      claimants, exactly capacity rows.
 *
 * Two crash points, because V1b and V2 leak differently:
 *
 *   after-guard      V1b's atomic guard has incremented `seatsBooked` and the row was
 *                    never inserted (ADR-0002's accepted leak). One seat, Mongo.
 *   after-redis-decr V2's gate has spent a unit and Mongo was never touched. One seat,
 *                    Redis only.
 *
 * The script owns the API's lifecycle: it spawns the process on its own port, kills it by
 * arming a chaos flag (a real `process.exit`, not a throw - a throw would be compensated
 * and there would be no leak to repair), then restarts it and measures.
 *
 *   pnpm --filter @seatlock/api build
 *   pnpm --filter @seatlock/api chaos:1
 *
 * The running dev API is untouched: this uses CHAOS_PORT (default 3010).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MongoClient, ObjectId, type Db } from "mongodb";
import Redis from "ioredis";

const PORT = Number(process.env.CHAOS_PORT ?? 3010);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const API_DIR = process.cwd();
const PASSWORD = "chaos-password-123";
/** PLAN §12: the number the report is allowed to claim. */
const CONVERGENCE_BUDGET_MS = 10_000;
const CAPACITY = 3;

type Point = "after-guard" | "after-redis-decr";

const FLAG: Record<Point, string> = {
  "after-guard": "FAIL_AFTER_GUARD",
  "after-redis-decr": "FAIL_AFTER_REDIS_DECR",
};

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

function startApi(extraEnv: Record<string, string>): Api {
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: API_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      SEAT_STRATEGY: "v2",
      SEAT_FAIL_MODE: "open",
      // The sweep is not what repairs a crash; boot is. Keep the sweep out of the timing.
      RECONCILE_INTERVAL_MS: "60000",
      ...extraEnv,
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

async function waitForHealth(api: Api, timeoutMs: number): Promise<number> {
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
      const response = await fetch(`${BASE}/health`);
      if (response.ok) {
        const health = (await response.json()) as { status?: string };
        if (health.status === "ok") return Date.now() - startedAt;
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
// Fixtures: a course, a section in the open term, and a student per claim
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
    code: `CHAOS${tag}`,
    title: `Chaos fixture ${tag}`,
    credits: 3,
    department: "Computer Science",
    createdAt: now,
    updatedAt: now,
  });
  const section = await db.collection("sections").insertOne({
    courseId: course.insertedId,
    termId: term!._id,
    instructor: "Dr. Chaos",
    schedule: { days: ["Fri"], start: "08:00", end: "09:00", room: "CHAOS" },
    capacity,
    seatsBooked: 0,
    hot: false,
    createdAt: now,
    updatedAt: now,
  });

  return {
    courseId: course.insertedId,
    sectionId: section.insertedId,
    emails: [],
  };
}

/** A fresh student per claim: the unique (student, section) index would hide the race. */
async function makeStudent(fixture: Fixture, label: string): Promise<string> {
  const email = `chaos-${label}-${suffix()}@seatlock.test`.toLowerCase();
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
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${BASE}/registrations`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ sectionId, idempotencyKey: crypto.randomUUID() }),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function cleanup(db: Db, fixture: Fixture | null): Promise<void> {
  if (!fixture) return;
  await db
    .collection("registrations")
    .deleteMany({ sectionId: fixture.sectionId });
  await db.collection("sections").deleteOne({ _id: fixture.sectionId });
  await db.collection("courses").deleteOne({ _id: fixture.courseId });
  if (fixture.emails.length > 0) {
    await db.collection("users").deleteMany({ email: { $in: fixture.emails } });
  }
}

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

interface State {
  rows: number;
  seatsBooked: number;
  budget: number | null;
  capacity: number;
}

async function observe(
  db: Db,
  redis: Redis,
  sectionId: ObjectId,
): Promise<State> {
  const section = await db
    .collection("sections")
    .findOne({ _id: sectionId }, { projection: { capacity: 1, seatsBooked: 1 } });
  const rows = await db
    .collection("registrations")
    .countDocuments({ sectionId, status: "active" });
  const budget = await redis.get(`seatlock:seat:${String(sectionId)}`);
  return {
    rows,
    seatsBooked: section?.seatsBooked ?? -1,
    budget: budget === null ? null : Number(budget),
    capacity: section?.capacity ?? -1,
  };
}

interface Metric {
  name: string;
  labels: Record<string, string>;
  value: number;
}

async function scrapeMetrics(): Promise<Metric[]> {
  const response = await fetch(`${BASE}/metrics`);
  check(response.ok, `metrics returned ${response.status}`);
  const body = await response.text();
  const metrics: Metric[] = [];
  for (const line of body.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9.e+-]+)$/.exec(line);
    if (!match) continue;
    const labels: Record<string, string> = {};
    for (const pair of match[2]?.matchAll(/(\w+)="([^"]*)"/g) ?? []) {
      labels[pair[1]] = pair[2];
    }
    metrics.push({ name: match[1], labels, value: Number(match[3]) });
  }
  return metrics;
}

function metric(metrics: Metric[], name: string, labels: Record<string, string> = {}): number {
  return (
    metrics.find(
      (candidate) =>
        candidate.name === name &&
        Object.entries(labels).every(([key, value]) => candidate.labels[key] === value),
    )?.value ?? 0
  );
}

// ---------------------------------------------------------------------------
// One scenario
// ---------------------------------------------------------------------------

async function scenario(
  db: Db,
  redis: Redis,
  point: Point,
): Promise<void> {
  const flag = FLAG[point];
  log(`\n=== chaos: ${point} (${flag}=1) ===`);

  const fixture = await makeSection(db, CAPACITY);
  const sectionId = String(fixture.sectionId);
  const before = await observe(db, redis, fixture.sectionId);
  ok(`fixture section ${sectionId} capacity=${before.capacity}`);

  let api = startApi({ [flag]: "1" });
  try {
    await waitForHealth(api, 30_000);
    ok("API up with the chaos point armed");

    const cookie = await makeStudent(fixture, point);
    ok("student signed up through the real signup path");

    // The claim that dies. The response cannot arrive: the process exits inside the
    // handler. Any status here would mean the chaos point was not reached.
    let crashed = false;
    try {
      const result = await claim(cookie, sectionId);
      log(`  note: claim returned ${result.status} - the flag may not be armed`);
    } catch {
      crashed = true;
    }

    const exit = await Promise.race([api.exited, sleep(15_000).then(() => null)]);
    check(exit !== null, "the API exited");
    check(
      crashed,
      "the claim never answered (the process died mid-request)",
    );
    check(
      exit!.code === 137,
      `exit code is 137 (got ${exit!.code}/${exit!.signal})`,
    );
    ok("API killed with code 137 inside the claim handler");

    const leaked = await observe(db, redis, fixture.sectionId);
    log(
      `  leak: rows=${leaked.rows} seatsBooked=${leaked.seatsBooked} ` +
        `redis_budget=${leaked.budget} capacity=${leaked.capacity}`,
    );

    // The only acceptable direction: a seat counted that nobody holds (Mongo), or a unit
    // spent that nobody holds (Redis). Never fewer seats counted than rows.
    check(leaked.rows === 0, "no registration row was created");
    check(
      leaked.seatsBooked >= leaked.rows,
      "the counter is pessimistic: it counts at least the rows that exist",
    );
    check(
      leaked.budget !== null && leaked.budget <= leaked.capacity - leaked.rows,
      "the gate budget is pessimistic: it admits at most the seats that exist",
    );
    if (point === "after-guard") {
      check(leaked.seatsBooked === 1, "V1b leaked exactly one seat into seatsBooked");
      check(leaked.budget === CAPACITY - 1, "the gate also spent its unit");
    } else {
      check(leaked.seatsBooked === 0, "Mongo was never touched");
      check(leaked.budget === CAPACITY - 1, "the gate spent its unit");
    }
    ok("leak is one seat, in the safe direction");

    // 2. Restart. Boot reconciliation runs before the server accepts a claim, so the
    //    health check answering is itself the convergence signal.
    const restartStartedAt = Date.now();
    api = startApi({});
    const healthyAfter = await waitForHealth(api, 30_000);
    ok(`restarted and healthy in ${Date.now() - restartStartedAt}ms (boot reconcile awaited)`);
    check(
      healthyAfter <= CONVERGENCE_BUDGET_MS,
      `converged inside the ${CONVERGENCE_BUDGET_MS}ms budget`,
    );

    let healed = await observe(db, redis, fixture.sectionId);
    const healedAt = Date.now() - restartStartedAt;
    check(healed.rows === 0, "still no rows");
    check(
      healed.seatsBooked === healed.rows,
      `seatsBooked repaired to the count (got ${healed.seatsBooked}, rows ${healed.rows})`,
    );
    check(
      healed.budget === healed.capacity - healed.rows,
      `gate budget rebuilt from Mongo (got ${healed.budget})`,
    );
    ok(`drift zero ${healedAt}ms after the restart`);

    // 3. The repair must be visible as a repair, not as a coincidence.
    const metrics = await scrapeMetrics();
    const repaired = {
      mongo: metric(metrics, "reconcile_repairs_total", { store: "mongo" }),
      redis: metric(metrics, "reconcile_repairs_total", { store: "redis" }),
    };
    const recordedDrift = {
      mongo: metric(metrics, "reconcile_drift", { store: "mongo" }),
      redis: metric(metrics, "reconcile_drift", { store: "redis" }),
    };
    const bootRuns = metric(metrics, "reconcile_runs_total", {
      mode: "boot",
      result: "ok",
    });
    log(
      `  reconcile: boot_runs=${bootRuns} repairs(mongo=${repaired.mongo} redis=${repaired.redis}) ` +
        `last_drift(mongo=${recordedDrift.mongo} redis=${recordedDrift.redis})`,
    );
    check(bootRuns >= 1, "a boot pass ran");
    check(
      recordedDrift.mongo + recordedDrift.redis >= 1,
      "the boot pass recorded the drift it had to repair",
    );
    if (point === "after-guard") {
      check(repaired.mongo >= 1, "the boot pass rebuilt a counter from registrations");
      check(recordedDrift.mongo >= 1, "the drift was in seatsBooked");
    } else {
      check(repaired.redis >= 1, "the boot pass rebuilt the gate budget");
      check(recordedDrift.redis >= 1, "the drift was in the gate budget");
    }
    ok("the reconciler reports the repair, in the store that leaked");

    // 4. Zero oversell after the repair: capacity seats, capacity+2 claimants.
    const claimants = await Promise.all(
      Array.from({ length: CAPACITY + 2 }, (_, index) =>
        makeStudent(fixture, `${point}-race-${index}`).then((cookie) =>
          claim(cookie, sectionId),
        ),
      ),
    );
    const created = claimants.filter((result) => result.status === 201).length;
    const conflict = claimants.filter((result) => result.status === 409).length;
    const other = claimants.length - created - conflict;
    const after = await observe(db, redis, fixture.sectionId);
    log(
      `  race: created=${created} conflict=${conflict} other=${other} ` +
        `rows=${after.rows} seatsBooked=${after.seatsBooked} budget=${after.budget}`,
    );
    check(created === CAPACITY, `exactly ${CAPACITY} claims won`);
    check(conflict === CAPACITY + 2 - CAPACITY, "the rest were refused with 409");
    check(other === 0, "no 5xx and no shed claims");
    check(after.rows <= after.capacity, "no oversell");
    check(after.seatsBooked === after.rows, "counter and rows agree at rest");
    ok("capacity seats, no oversell, counter exact");
  } finally {
    await stopApi(api);
    await cleanup(db, fixture);
    await redis.del(
      `seatlock:seat:${sectionId}`,
      `seatlock:seat:capacity:${sectionId}`,
      `seatlock:reconcile:${sectionId}`,
    );
  }
}

async function main(): Promise<void> {
  if (!existsSync(join(API_DIR, "dist", "main.js"))) {
    throw new Error("dist/main.js is missing - run `pnpm --filter @seatlock/api build`");
  }

  // A second API instance is a second reconciler, and its sweep would repair the leak
  // this script is trying to observe. Refuse rather than measure a race between two
  // observers.
  for (const port of [3001, 3011, 3012]) {
    if (port === PORT) continue;
    const running = await fetch(`http://127.0.0.1:${port}/api/v1/health`)
      .then((response) => response.ok)
      .catch(() => false);
    if (running) {
      throw new Error(
        `an API is already listening on :${port} and is also a reconciler - ` +
          `stop it first (its sweep would repair the leak before this test sees it)`,
      );
    }
  }

  const mongo = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await mongo.connect();
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });

  try {
    const db = mongo.db();
    await db.admin().command({ ping: 1 });
    const pong = await redis.ping();
    check(pong === "PONG", "Redis answers");

    await scenario(db, redis, "after-guard");
    await scenario(db, redis, "after-redis-decr");

    log("\nchaos #1 passed: both leaks repaired at boot, zero oversell after repair");
  } finally {
    redis.disconnect();
    await mongo.close();
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`\nchaos #1 FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});
