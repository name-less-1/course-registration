/**
 * Chaos #2 (PLAN §8) — the row is committed, the answer never arrives.
 *
 * Chaos #1 proves the reconciler. This proves the other half of exactly-once: a client that
 * never learned it won must not be able to win twice. The failure is ordinary — the process
 * dies after the insert and before the response is written, so the seat is *sold and
 * unacknowledged*. Nothing leaks here, and no repair is needed; what is needed is that the
 * student's retry is answered from the row that already exists.
 *
 * The scenario:
 *
 *   1. arm FAIL_AFTER_COMMIT, sign up a student, claim with a known idempotency key;
 *   2. the process exits 137 mid-request, leaving one registration and one spent seat;
 *   3. restart, and re-send the *same* key — it must return the same registration id,
 *      not a second row and not a 409;
 *   4. fill the section, then oversubscribe it: capacity seats, no oversell, counters exact.
 *
 *   pnpm --filter @seatlock/api build
 *   pnpm --filter @seatlock/api chaos:2
 *
 * Uses CHAOS_PORT (default 3011) so a running dev API is untouched.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MongoClient, ObjectId, type Db } from "mongodb";
import Redis from "ioredis";

const PORT = Number(process.env.CHAOS_PORT ?? 3011);
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const API_DIR = process.cwd();
const PASSWORD = "chaos-password-123";
const CONVERGENCE_BUDGET_MS = 10_000;
const CAPACITY = 3;
/** Minted once: the whole test is that this key has one answer for the rest of time. */
const KEY = crypto.randomUUID();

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
      // Boot repair is what matters here; keep the sweep out of the timing.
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
    code: `CHAOS2${tag}`,
    title: `Chaos 2 fixture ${tag}`,
    credits: 3,
    department: "Computer Science",
    createdAt: now,
    updatedAt: now,
  });
  const section = await db.collection("sections").insertOne({
    courseId: course.insertedId,
    termId: term!._id,
    instructor: "Dr. Chaos",
    schedule: { days: ["Fri"], start: "09:00", end: "10:00", room: "CHAOS" },
    capacity,
    seatsBooked: 0,
    hot: false,
    createdAt: now,
    updatedAt: now,
  });

  return { courseId: course.insertedId, sectionId: section.insertedId, emails: [] };
}

async function makeStudent(fixture: Fixture, label: string): Promise<string> {
  const email = `chaos2-${label}-${suffix()}@seatlock.test`.toLowerCase();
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
  idempotencyKey: string,
): Promise<{ status: number; body: { registrationId?: string } | null }> {
  const response = await fetch(`${BASE}/registrations`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ sectionId, idempotencyKey }),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function cleanup(db: Db, fixture: Fixture | null): Promise<void> {
  if (!fixture) return;
  await db.collection("registrations").deleteMany({ sectionId: fixture.sectionId });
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

async function observe(db: Db, redis: Redis, sectionId: ObjectId): Promise<State> {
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

// ---------------------------------------------------------------------------
// The scenario
// ---------------------------------------------------------------------------

async function scenario(db: Db, redis: Redis): Promise<void> {
  log("\n=== chaos #2: killed after commit, before the response ===");

  const fixture = await makeSection(db, CAPACITY);
  const sectionId = String(fixture.sectionId);
  ok(`fixture section ${sectionId} capacity=${CAPACITY}`);

  let api = startApi({ FAIL_AFTER_COMMIT: "1" });
  try {
    await waitForHealth(api, 30_000);
    ok("API up with FAIL_AFTER_COMMIT armed");

    const cookie = await makeStudent(fixture, "winner");
    ok("student signed up through the real signup path");

    // The claim that dies after writing its row. Any status here means the chaos point was
    // not reached, and the test would be measuring nothing.
    let answered = false;
    try {
      const result = await claim(cookie, sectionId, KEY);
      answered = true;
      log(`  note: claim returned ${result.status} - the flag may not be armed`);
    } catch {
      answered = false;
    }

    const exit = await Promise.race([api.exited, sleep(15_000).then(() => null)]);
    check(exit !== null, "the API exited");
    check(!answered, "the claim never answered (the process died mid-request)");
    check(
      exit!.code === 137,
      `exit code is 137 (got ${exit!.code}/${exit!.signal})`,
    );
    ok("API killed with code 137 after the commit");

    // The decisive difference from chaos #1: the seat is not leaked, it is *sold*. The row
    // and the counter agree, and the gate has spent its unit.
    const sold = await observe(db, redis, fixture.sectionId);
    log(
      `  state: rows=${sold.rows} seatsBooked=${sold.seatsBooked} ` +
        `redis_budget=${sold.budget} capacity=${sold.capacity}`,
    );
    check(sold.rows === 1, "exactly one registration was committed");
    check(sold.seatsBooked === sold.rows, "the counter matches the row - no leak");
    check(
      sold.budget === sold.capacity - sold.rows,
      "the gate's unit was spent on a seat that exists",
    );
    ok("one seat sold, nothing leaked");

    // Restart. Boot reconciliation sees a consistent section and must not invent a repair.
    const restartStartedAt = Date.now();
    api = startApi({});
    await waitForHealth(api, 30_000);
    ok(`restarted and healthy in ${Date.now() - restartStartedAt}ms`);

    const healed = await observe(db, redis, fixture.sectionId);
    check(healed.rows === 1, "the row survived the restart");
    check(healed.seatsBooked === healed.rows, "drift is zero, as it should be");
    log(
      `  after restart ${Date.now() - restartStartedAt}ms: rows=${healed.rows} ` +
        `seatsBooked=${healed.seatsBooked} budget=${healed.budget} ` +
        `(budget ${CONVERGENCE_BUDGET_MS / 1000}s bound)`,
    );

    // The retry. Same key, same student, and the only correct answer is the original row.
    const row = await db
      .collection("registrations")
      .findOne({ idempotencyKey: KEY }, { projection: { _id: 1 } });
    check(Boolean(row), "the committed row carries the idempotency key");

    const retry = await claim(cookie, sectionId, KEY);
    check(retry.status === 201, `the retry is answered (got ${retry.status})`);
    check(
      retry.body?.registrationId === String(row!._id),
      "the retry returns the original registration, not a new one",
    );

    const afterRetry = await observe(db, redis, fixture.sectionId);
    log(
      `  retry: status=201 registrationId=${retry.body?.registrationId} ` +
        `rows=${afterRetry.rows} seatsBooked=${afterRetry.seatsBooked}`,
    );
    check(afterRetry.rows === 1, "the retry did not book a second row");
    check(afterRetry.seatsBooked === 1, "the retry did not spend a second seat");
    ok("exactly-once survives a client that never heard the answer");

    // Now the ordinary part: the section still sells exactly its capacity.
    const fillers = await Promise.all(
      Array.from({ length: CAPACITY - 1 }, (_, index) =>
        makeStudent(fixture, `fill-${index}`).then((fillerCookie) =>
          claim(fillerCookie, sectionId, crypto.randomUUID()),
        ),
      ),
    );
    check(
      fillers.every((result) => result.status === 201),
      `the remaining ${CAPACITY - 1} seats sold (got ${fillers.map((r) => r.status).join(",")})`,
    );

    const losers = await Promise.all(
      Array.from({ length: 2 }, (_, index) =>
        makeStudent(fixture, `loser-${index}`).then((loserCookie) =>
          claim(loserCookie, sectionId, crypto.randomUUID()),
        ),
      ),
    );
    const conflict = losers.filter((result) => result.status === 409).length;
    const other = losers.length - conflict;
    check(conflict === losers.length, "the rest were refused with 409");
    check(other === 0, "no 5xx and no shed claims");

    const final = await observe(db, redis, fixture.sectionId);
    log(
      `  filled: rows=${final.rows} seatsBooked=${final.seatsBooked} ` +
        `budget=${final.budget} capacity=${final.capacity}`,
    );
    check(final.rows === final.capacity, `exactly ${CAPACITY} rows`);
    check(final.seatsBooked === final.rows, "counter and rows agree");
    check(final.rows <= final.capacity, "no oversell");
    ok("capacity seats, no oversell, one answer per key");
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

  // A second reconciler would repair nothing here, but a second API on the port would make
  // the "did it exit" assertion meaningless.
  for (const port of [3001, 3010, 3012]) {
    if (port === PORT) continue;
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

    await scenario(db, redis);

    log("\nchaos #2 passed: a committed claim survives a client that never heard it");
  } finally {
    redis.disconnect();
    await mongo.close();
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`\nchaos #2 FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
});
