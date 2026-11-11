/**
 * One command for the whole campaign (PLAN §7.4).
 *
 *   pnpm --filter @seatlock/api campaign
 *
 * What it does, per version and per profile:
 *
 *   1. stop any API instance, wipe `registrations`, zero `seatsBooked`, delete the gate's
 *      Redis keys — every run starts from the same dataset (PLAN §7.1);
 *   2. start the API with that version's `SEAT_STRATEGY` / `SEAT_FAIL_MODE` and wait for
 *      `/health`, which is *after* the boot reconciliation;
 *   3. run k6, sampling the API's CPU/RSS and the two containers while it runs;
 *   4. read the truth back out of Mongo: active rows per section against capacity, and
 *      `seatsBooked - rows` (drift). k6's counters are not evidence on their own;
 *   5. write one JSON per run and a summary at the end.
 *
 * There is no `POST /admin/reset` and there should not be: a reset endpoint in a running
 * system is a loaded gun. The campaign is an operator, so it talks to Mongo directly and
 * only while the API is stopped.
 *
 * Env knobs (all optional):
 *
 *   CAMPAIGN_VERSIONS   v0,v1,v1b,v2a          comma list — v2b is not run under load
 *                       (SEAT_FAIL_MODE only changes the Redis-unavailable branch, which
 *                       is exercised by the outage test, not by load)
 *   CAMPAIGN_PROFILES   herd,baseline,ramp,soak
 *   BASELINE_RATE       200      offered claims/s
 *   BASELINE_DURATION   3m
 *   RAMP_STAGES         (PLAN's 100→500→1000→2000, 10s + 3×60s)
 *   SOAK_RATE           400
 *   SOAK_DURATION       10m
 *   SOAK_VERSIONS       v1b,v2a  soak is long; it is run on the candidates only
 *   HERD_STUDENTS       500
 *   CAMPAIGN_SAMPLE_MS  15000    API/container sampling period
 *   CAMPAIGN_TOKENS_ONLY 1       mint tokens and exit (for ad-hoc k6 runs)
 *   CAMPAIGN_OUT_DIR    (new dir) write into an existing campaign directory instead of
 *                       creating one — used to finish a run that was interrupted
 *   CAMPAIGN_REUSE      1        when CAMPAIGN_OUT_DIR holds a completed arm, keep it
 *                       instead of re-running it (`0` forces a full re-run)
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { MongoClient, ObjectId, type Db } from "mongodb";
import Redis from "ioredis";

const execFileAsync = promisify(execFile);

const API_DIR = process.cwd();
const ROOT = resolve(API_DIR, "..", "..");
const BASE = "http://127.0.0.1:3001";
const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const K6 = process.env.K6 ?? "C:\\Program Files\\k6\\k6.exe";

const SAMPLE_MS = Number(process.env.CAMPAIGN_SAMPLE_MS ?? 15_000);
const CORE_COUNT = cpus().length;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const startedAt = Date.now();

function log(message: string): void {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(0).padStart(4);
  // eslint-disable-next-line no-console
  console.log(`[${seconds}s] ${message}`);
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

interface VersionSpec {
  label: string;
  strategy: "v0" | "v1" | "v1b" | "v2";
  failMode: "open" | "closed";
  note: string;
}

const VERSIONS: Record<string, VersionSpec> = {
  v0: {
    label: "v0",
    strategy: "v0",
    failMode: "open",
    note: "read-check-write, the control",
  },
  v1: {
    label: "v1",
    strategy: "v1",
    failMode: "open",
    note: "multi-document transaction",
  },
  v1b: {
    label: "v1b",
    strategy: "v1b",
    failMode: "open",
    note: "atomic guard + compensation",
  },
  v2a: {
    label: "v2a",
    strategy: "v2",
    failMode: "open",
    note: "Redis gate, fail-open",
  },
  v2b: {
    label: "v2b",
    strategy: "v2",
    failMode: "closed",
    note: "Redis gate, fail-closed",
  },
};

type Profile = "herd" | "baseline" | "ramp" | "soak";

// ---------------------------------------------------------------------------
// The API process
// ---------------------------------------------------------------------------

interface Api {
  child: ChildProcess;
  output: string[];
  exited: Promise<number | null>;
}

function startApi(spec: VersionSpec): Api {
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: API_DIR,
    env: {
      ...process.env,
      PORT: "3001",
      SEAT_STRATEGY: spec.strategy,
      SEAT_FAIL_MODE: spec.failMode,
      // PLAN §6's interval, not a test-tuned one: the sweeps are part of what the soak
      // measures. Boot reconciliation is what makes the dataset clean before each run.
      RECONCILE_INTERVAL_MS: process.env.RECONCILE_INTERVAL_MS ?? "30000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const output: string[] = [];
  const collect = (chunk: Buffer) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line.trim()) output.push(line.replace(/\u001b\[[0-9;]*m/g, ""));
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<number | null>((done) => {
    child.on("exit", (code) => done(code));
  });

  return { child, output, exited };
}

async function waitHealthy(api: Api, timeoutMs: number): Promise<Health> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (api.child.exitCode !== null) {
      throw new Error(
        `API exited (${api.child.exitCode}) before becoming healthy:\n` +
          api.output.slice(-20).join("\n"),
      );
    }
    try {
      const response = await fetch(`${BASE}/api/v1/health`);
      if (response.ok) {
        const health = (await response.json()) as Health;
        if (health.status === "ok") return health;
      }
    } catch {
      // not listening yet
    }
    await sleep(150);
  }
  throw new Error(
    `API did not answer /health within ${timeoutMs}ms:\n` + api.output.slice(-20).join("\n"),
  );
}

async function stopApi(api: Api): Promise<void> {
  if (api.child.exitCode !== null) return;
  api.child.kill();
  const exited = await Promise.race([
    api.exited.then(() => true),
    sleep(8_000).then(() => false),
  ]);
  if (!exited) {
    log("API did not exit on SIGTERM; killing");
    api.child.kill("SIGKILL");
    await api.exited;
  }
}

interface Health {
  status: string;
  strategy?: string;
  reconcile?: {
    intervalMs: number;
    quiescenceMs: number;
    last: {
      mode: string;
      durationMs: number;
      sections?: number;
      repairedSections: number;
      seatsBookedDrift: number;
      redisDrift: number;
      redisWrites?: number;
    } | null;
  };
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

async function mongoSnapshot(db: Db) {
  const status = (await db.admin().command({ serverStatus: 1 })) as {
    metrics?: Record<string, number | Record<string, number>>;
    opcounters?: Record<string, number>;
    transactions?: Record<string, number>;
  };
  const metrics = (status.metrics ?? {}) as {
    operation?: Record<string, number>;
    commands?: Record<string, number>;
  };
  // Transactions are a top-level `serverStatus` block, not `metrics.transactions`. Reading
  // the wrong path reports zero transactions for V1 — the version whose entire cost model is
  // a transaction — which would silently move all of its work into the "nothing happened"
  // column of the report.
  const transactions = status.transactions ?? {};
  const wanted = (path: string) => metrics.commands?.[path] ?? 0;
  return {
    at: Date.now(),
    writeConflicts: metrics.operation?.writeConflicts ?? 0,
    inserts: wanted("insert"),
    updates: wanted("update"),
    findAndModify: wanted("findAndModify"),
    transactionsStarted: transactions.totalStarted ?? 0,
    transactionsCommitted: transactions.totalCommitted ?? 0,
    transactionsAborted: transactions.totalAborted ?? 0,
    opInsert: status.opcounters?.insert ?? 0,
    opUpdate: status.opcounters?.update ?? 0,
    opQuery: status.opcounters?.query ?? 0,
  };
}

interface RedisSnapshot {
  at: number;
  commands: number;
  opsPerSec: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  usedMemory: number;
  connectedClients: number;
  /** Per-command call counts. The answer to "why did Redis do 140 ops/s when V1 uses no Redis". */
  commandCalls: Record<string, number>;
}

async function redisSnapshot(redis: Redis): Promise<RedisSnapshot> {
  // `info()` returns the default section only, which has no `cmdstat_*` lines; the per-command
  // counters live in their own section.
  const [info, commandInfo] = await Promise.all([
    redis.info(),
    redis.info("commandstats"),
  ]);
  const value = (key: string, source = info): number => {
    const match = source.match(new RegExp(`^${key}:(\\S+)`, "m"));
    return match ? Number(match[1]) : 0;
  };
  const commandCalls: Record<string, number> = {};
  for (const line of commandInfo.split("\n")) {
    const match = line.match(/^cmdstat_([^:]+):calls=(\d+)/);
    if (match) commandCalls[match[1]] = Number(match[2]);
  }
  return {
    at: Date.now(),
    commands: value("total_commands_processed"),
    opsPerSec: value("instantaneous_ops_per_sec"),
    keyspaceHits: value("keyspace_hits"),
    keyspaceMisses: value("keyspace_misses"),
    usedMemory: value("used_memory"),
    connectedClients: value("connected_clients"),
    commandCalls,
  };
}

async function apiSample(pid: number) {
  try {
    const { stdout } = await execFileAsync("powershell", [
      "-NoProfile",
      "-Command",
      `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.CPU)|$($p.WorkingSet64)"`,
    ]);
    const [cpuSeconds, workingSet] = stdout.trim().split("|").map(Number);
    if (!Number.isFinite(cpuSeconds)) return null;
    return { cpuSeconds, rssMb: workingSet / (1024 * 1024) };
  } catch {
    return null;
  }
}

async function dockerSample() {
  try {
    const { stdout } = await execFileAsync("docker", [
      "stats",
      "--no-stream",
      "--format",
      "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}",
    ]);
    const rows: Record<string, { cpuPct: number; memMb: number }> = {};
    for (const line of stdout.split(/\r?\n/)) {
      const [name, cpu, mem] = line.split("|");
      if (!name) continue;
      rows[name] = {
        cpuPct: Number(String(cpu).replace("%", "")) || 0,
        memMb: Number(String(mem).split("/")[0].trim().replace(/[A-Za-z]+$/, "")) || 0,
      };
    }
    return rows;
  } catch {
    return null;
  }
}

interface Sample {
  atMs: number;
  api: { cpuSeconds: number; rssMb: number } | null;
  docker: Record<string, { cpuPct: number; memMb: number }> | null;
}

async function sampleWhile(k6: ChildProcess, apiPid: number, runStart: number) {
  const samples: Sample[] = [];
  let nextAt = Date.now() + SAMPLE_MS;
  while (k6.exitCode === null) {
    await sleep(500);
    if (Date.now() < nextAt) continue;
    nextAt = Date.now() + SAMPLE_MS;
    const [api, docker] = await Promise.all([apiSample(apiPid), dockerSample()]);
    samples.push({ atMs: Date.now() - runStart, api, docker });
  }
  return samples;
}

/** Prometheus text → `{ "registration_attempts_total{result=\"created\"}": 12 }`. */
async function apiMetrics(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const response = await fetch(`${BASE}/api/v1/metrics`);
    if (!response.ok) return out;
    for (const line of (await response.text()).split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9.e+-]+)$/.exec(line);
      if (match) out.set(`${match[1]}${match[2] ?? ""}`, Number(match[3]));
    }
  } catch {
    // metrics are evidence, not the measurement; a failed scrape is recorded as absent
  }
  return out;
}

function metricDelta(
  before: Map<string, number>,
  after: Map<string, number>,
  name: string,
): number {
  return (after.get(name) ?? 0) - (before.get(name) ?? 0);
}

/**
 * k6 gives up at its own timeout; the server does not. Reading the truth back while claims
 * are still executing straddles commits — the counters are read first, the rows second — and
 * produces drift that is a property of read ordering rather than of the system. `v1/ramp`
 * showed `net -8` with zero repairs, which no transactional write can produce and a
 * half-read back-end can: 946 rows landed after the client stopped listening.
 *
 * So the read waits until nothing is executing and the attempt counter has stopped moving
 * (or for the bound, which is recorded rather than hidden). It costs seconds and removes a
 * whole class of false findings.
 */
async function waitForQuiescence(timeoutMs = 90_000): Promise<number> {
  const startedAt = Date.now();
  const attemptTotal = (metrics: Map<string, number>) =>
    (metrics.get('registration_attempts_total{result="created"}') ?? 0) +
    (metrics.get('registration_attempts_total{result="conflict"}') ?? 0) +
    (metrics.get('registration_attempts_total{result="error"}') ?? 0) +
    (metrics.get('registration_attempts_total{result="shed"}') ?? 0);

  // Two conditions, because one is not enough: the gauge empties between requests while
  // requests are still queued in the event loop, so "nothing executing" can be true for a
  // few hundred milliseconds in the middle of a backlog. Requiring the attempt counter to
  // also stop moving across a sample means the queue itself is empty.
  let previous = -1;
  for (;;) {
    const metrics = await apiMetrics();
    const inFlight = metrics.get("seat_claims_in_flight") ?? 0;
    const attempts = attemptTotal(metrics);
    if (inFlight === 0 && attempts === previous) return Date.now() - startedAt;
    previous = attempts;
    if (Date.now() - startedAt >= timeoutMs) return Date.now() - startedAt;
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  let cursor = "0";
  const keys: string[] = [];
  do {
    const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 500);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== "0");
  return keys;
}

interface ResetReport {
  deletedRegistrations: number;
  deletedKeys: number;
}

async function reset(db: Db, redis: Redis): Promise<ResetReport> {
  const deletedRegistrations = await db.collection("registrations").deleteMany({});
  await db.collection("sections").updateMany({}, { $set: { seatsBooked: 0 } });
  const keys = await scanKeys(redis, "seatlock:*");
  if (keys.length > 0) await redis.del(...keys);
  return { deletedRegistrations: deletedRegistrations.deletedCount ?? 0, deletedKeys: keys.length };
}

interface CatalogueState {
  sections: number;
  rows: number;
  oversoldSeats: number;
  oversoldSections: number;
  driftAbs: number;
  /**
   * Signed: `seatsBooked - rows`. The sign is the whole story — positive means claims have
   * counted seats the rows do not account for yet (in flight, or leaked), negative means the
   * counter is low, which is the direction that lets the guard oversell.
   */
  driftNet: number;
  driftSections: number;
}

/** The independent read-back: rows per section against capacity, and counter vs rows. */
async function catalogueState(db: Db): Promise<CatalogueState> {
  const sections = await db
    .collection("sections")
    .find({}, { projection: { capacity: 1, seatsBooked: 1 } })
    .toArray();
  const grouped = await db
    .collection("registrations")
    .aggregate([{ $match: { status: "active" } }, { $group: { _id: "$sectionId", rows: { $sum: 1 } } }])
    .toArray();
  const rowsBySection = new Map(grouped.map((row) => [String(row._id), row.rows as number]));

  let rows = 0;
  let oversoldSeats = 0;
  let oversoldSections = 0;
  let driftAbs = 0;
  let driftNet = 0;
  let driftSections = 0;

  for (const section of sections) {
    const count = rowsBySection.get(String(section._id)) ?? 0;
    rows += count;
    if (count > section.capacity) {
      oversoldSeats += count - section.capacity;
      oversoldSections += 1;
    }
    const drift = (section.seatsBooked ?? 0) - count;
    if (drift !== 0) {
      driftAbs += Math.abs(drift);
      driftNet += drift;
      driftSections += 1;
    }
  }

  return {
    sections: sections.length,
    rows,
    oversoldSeats,
    oversoldSections,
    driftAbs,
    driftNet,
    driftSections,
  };
}

interface Fixture {
  courseId: ObjectId;
  sections: { id: ObjectId; capacity: number }[];
}

async function makeHerdFixtures(db: Db, capacities: number[]): Promise<Fixture> {
  const now = new Date();
  const term = await db.collection("terms").findOne(
    {
      registrationOpensAt: { $lte: now },
      registrationClosesAt: { $gte: now },
    },
    { sort: { registrationClosesAt: -1 } },
  );
  if (!term) throw new Error("no open term — run `pnpm seed`");

  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase();
  const course = await db.collection("courses").insertOne({
    code: `LOAD${tag}`,
    title: `Load fixture ${tag}`,
    credits: 3,
    department: "Computer Science",
    createdAt: now,
    updatedAt: now,
  });

  const sections = [];
  for (const [index, capacity] of capacities.entries()) {
    const result = await db.collection("sections").insertOne({
      courseId: course.insertedId,
      termId: term._id,
      instructor: "Load harness",
      schedule: { days: ["Fri"], start: "08:00", end: "09:00", room: `LOAD-${index}` },
      capacity,
      seatsBooked: 0,
      hot: false,
      createdAt: now,
      updatedAt: now,
    });
    sections.push({ id: result.insertedId, capacity });
  }

  return { courseId: course.insertedId, sections };
}

async function dropFixtures(db: Db, redis: Redis, fixture: Fixture): Promise<void> {
  const ids = fixture.sections.map((section) => section.id);
  await db.collection("registrations").deleteMany({ sectionId: { $in: ids } });
  await db.collection("sections").deleteMany({ _id: { $in: ids } });
  await db.collection("courses").deleteOne({ _id: fixture.courseId });
  await redis.del(
    ...ids.flatMap((id) => [
      `seatlock:seat:${String(id)}`,
      `seatlock:seat:capacity:${String(id)}`,
      `seatlock:reconcile:${String(id)}`,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** Same HS256 shape the login endpoint issues; the API verifies it identically. */
function signToken(sub: string, secret: string, ttlSeconds = 6 * 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ sub, role: "student", iat: now, exp: now + ttlSeconds }),
  );
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function accessSecret(): { secret: string; source: string } {
  const envFile = join(ROOT, ".env");
  if (existsSync(envFile)) {
    const match = readFileSync(envFile, "utf8").match(/^JWT_ACCESS_SECRET=(.*)$/m);
    const value = match?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (value) return { secret: value, source: ".env" };
  }
  return {
    secret: process.env.JWT_ACCESS_SECRET ?? "dev-access-secret",
    source: "environment/default",
  };
}

async function mintTokens(db: Db): Promise<{ path: string; count: number; source: string }> {
  const { secret, source } = accessSecret();
  const users = await db
    .collection("users")
    .find(
      { email: { $regex: /^student\d+@seatlock\.test$/ }, role: "student" },
      { projection: { _id: 1 } },
    )
    .sort({ _id: 1 })
    .toArray();
  if (users.length < 100) {
    throw new Error(`only ${users.length} load users found — run \`pnpm seed\``);
  }

  const tokens = users.map((user) => signToken(String(user._id), secret));
  const dir = join(ROOT, "load", "tmp");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "tokens.json");
  await writeFile(path, JSON.stringify(tokens), "utf8");
  return { path, count: tokens.length, source };
}

// ---------------------------------------------------------------------------
// k6
// ---------------------------------------------------------------------------

/**
 * Start k6 and hand back both handles: the child (so the sampler can watch it exit) and
 * the promise for the parsed summary (so the caller can await the result).
 */
function startK6(options: {
  script: string;
  env: Record<string, string>;
  outFile: string;
  timeoutMs: number;
}): { child: ChildProcess; done: Promise<Record<string, unknown>> } {
  const child = spawn(K6, ["run", "--quiet", options.script], {
    cwd: ROOT,
    env: { ...process.env, ...options.env, OUT_FILE: options.outFile },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

  const timer = setTimeout(() => {
    log(`k6 exceeded ${options.timeoutMs}ms — killing it`);
    child.kill();
  }, options.timeoutMs);

  const done = (async () => {
    const code = await new Promise<number | null>((resolve) => {
      child.on("exit", (value) => resolve(value));
    });
    clearTimeout(timer);

    // 99 is "a threshold was crossed", which is data, not a harness failure; the summary is
    // still written and the caller decides what it means.
    if (code !== 0 && code !== 99) {
      throw new Error(`k6 exited ${code}\n${stdout.slice(-2000)}\n${stderr.slice(-2000)}`);
    }
    return JSON.parse(await readFile(options.outFile, "utf8")) as Record<string, unknown>;
  })();

  return { child, done };
}

// ---------------------------------------------------------------------------
// One (version, profile) run
// ---------------------------------------------------------------------------

interface RunContext {
  db: Db;
  redis: Redis;
  outDir: string;
  tokensPath: string;
  population: number;
  runId: string;
}

interface RunResult {
  version: string;
  strategy: string;
  failMode: string;
  note: string;
  profile: string;
  sectionId?: string;
  capacity?: number;
  startedAt: string;
  wallSeconds: number;
  /** How long the harness waited for in-flight claims to finish before reading the truth. */
  quiesceMs: number;
  boot: Health["reconcile"] | null;
  k6: Record<string, unknown>;
  reset: ResetReport;
  endState: CatalogueState;
  apiMetrics: Record<string, number>;
  mongo: Record<string, number>;
  redis: {
    commands: number;
    opsPerSecDuring: number;
    keyspaceHits: number;
    keyspaceMisses: number;
    usedMemoryMb: number;
    topCommands: { name: string; calls: number }[];
  };
  api: { coresUsed: number; cpuPctOfMachine: number; rssStartMb: number; rssEndMb: number; rssPeakMb: number } | null;
  containers: { mongo: { cpuPct: number; memMb: number } | null; redis: { cpuPct: number; memMb: number } | null };
  samples: number;
  /** Set when the arm was carried over from an interrupted run rather than executed now. */
  reused?: boolean;
  error?: string;
}

/**
 * A finished arm, read back from a campaign directory that already has one.
 *
 * The reason this exists is unglamorous: a campaign is ~55 minutes on a machine that has
 * rebooted mid-run twice, and losing the completed arms to a reboot means the artifact never
 * finishes. Reuse is deliberately narrow — only a file that this script wrote, from a run
 * that produced a wall time, a k6 summary and an end state. k6 writes its own summary to the
 * same path while an arm is running (`OUT_FILE`), so "parses as JSON" is not the test.
 */
async function readCompletedRun(file: string): Promise<RunResult | null> {
  if (process.env.CAMPAIGN_REUSE === "0") return null;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as RunResult;
    if (parsed?.error) return null;
    if (typeof parsed.wallSeconds !== "number" || parsed.wallSeconds <= 0) return null;
    if (!parsed.endState || !parsed.k6 || !parsed.apiMetrics) return null;
    return { ...parsed, reused: true };
  } catch {
    return null;
  }
}

async function runProfile(
  ctx: RunContext,
  spec: VersionSpec,
  profile: Profile,
): Promise<RunResult[]> {
  const profiles: { name: string; capacity?: number }[] =
    profile === "herd"
      ? [
          { name: "herd-1", capacity: 1 },
          { name: "herd-fill", capacity: Number(process.env.HERD_FILL_CAPACITY ?? 50) },
        ]
      : [{ name: profile }];

  const results: RunResult[] = [];

  for (const entry of profiles) {
    const outFile = join(ctx.outDir, `${spec.label}-${entry.name}.json`);

    // Checked before the reset: a carried-over arm already had its clean start, so reusing
    // it must not touch the catalogue - the reset would only move the state the next arm is
    // about to reset anyway.
    const previous = await readCompletedRun(outFile);
    if (previous) {
      log(`${spec.label} / ${entry.name}: reusing the completed arm in ${ctx.outDir}`);
      results.push(previous);
      continue;
    }

    log(`${spec.label} / ${entry.name}: resetting`);
    const resetReport = await reset(ctx.db, ctx.redis);

    // The fixture is created *before* the API starts, so the boot pass sees it. A section
    // that appears after boot would take V2's lazy gate seeding from the first 500 claims
    // instead of from the reconciler, which is a harness artefact rather than a V2 number.
    let fixture: Fixture | null = null;
    if (entry.capacity !== undefined) {
      fixture = await makeHerdFixtures(ctx.db, [entry.capacity]);
    }

    const api = startApi(spec);
    try {
      const health = await waitHealthy(api, 45_000);
      log(
        `${spec.label} / ${entry.name}: API up (boot reconcile ${health.reconcile?.last?.durationMs ?? "?"}ms)`,
      );

      const sectionId = fixture ? String(fixture.sections[0].id) : undefined;
      const script = join(ROOT, "load", "k6", entry.name.startsWith("herd") ? "herd.js" : `${entry.name}.js`);

      const env: Record<string, string> = {
        BASE_URL: BASE,
        VERSION: spec.label,
        PROFILE: entry.name,
        RUN_ID: ctx.runId,
        TOKENS_FILE: ctx.tokensPath,
        POPULATION: String(ctx.population),
      };
      let timeoutMs = 180_000;

      if (entry.capacity !== undefined) {
        env.SECTION_ID = sectionId!;
        env.CAPACITY = String(entry.capacity);
        env.STUDENTS = process.env.HERD_STUDENTS ?? "500";
        timeoutMs = 240_000;
      } else if (entry.name === "baseline") {
        env.RATE = process.env.BASELINE_RATE ?? "200";
        env.DURATION = process.env.BASELINE_DURATION ?? "3m";
        env.PRE_VUS = process.env.BASELINE_PRE_VUS ?? "100";
        env.MAX_VUS = process.env.BASELINE_MAX_VUS ?? "600";
        timeoutMs = 600_000;
      } else if (entry.name === "ramp") {
        if (process.env.RAMP_STAGES) env.STAGES = process.env.RAMP_STAGES;
        if (process.env.RAMP_START_RATE) env.START_RATE = process.env.RAMP_START_RATE;
        env.PRE_VUS = process.env.RAMP_PRE_VUS ?? "200";
        env.MAX_VUS = process.env.RAMP_MAX_VUS ?? "4000";
        timeoutMs = 900_000;
      } else if (entry.name === "soak") {
        env.RATE = process.env.SOAK_RATE ?? "400";
        env.DURATION = process.env.SOAK_DURATION ?? "10m";
        env.PRE_VUS = process.env.SOAK_PRE_VUS ?? "200";
        env.MAX_VUS = process.env.SOAK_MAX_VUS ?? "800";
        timeoutMs = 1_500_000;
      }

      const pid = api.child.pid!;
      const apiStart = await apiSample(pid);
      const mongoBefore = await mongoSnapshot(ctx.db);
      const redisBefore = await redisSnapshot(ctx.redis);
      const metricsBefore = await apiMetrics();

      log(`${spec.label} / ${entry.name}: k6 start`);
      const wallStart = Date.now();
      const k6Run = startK6({ script, env, outFile, timeoutMs });
      const samples = await sampleWhile(k6Run.child, pid, wallStart);
      const k6 = await k6Run.done;
      const wallSeconds = (Date.now() - wallStart) / 1000;

      const apiEnd = await apiSample(pid);
      // Quiesce, then scrape, then stop, then read. Nothing below may observe a
      // half-applied run. The metrics are scraped after the drain for the same reason the
      // rows are read after it: a claim that lands during the drain is part of the run,
      // and scraping before it would report fewer creations than Mongo shows.
      const quiesceMs = await waitForQuiescence();
      const metricsAfter = await apiMetrics();
      await stopApi(api);
      const mongoAfter = await mongoSnapshot(ctx.db);
      const redisAfter = await redisSnapshot(ctx.redis);
      const endState = await catalogueState(ctx.db);

      const mongoDelta: Record<string, number> = {};
      for (const key of Object.keys(mongoAfter) as (keyof typeof mongoAfter)[]) {
        if (key === "at") continue;
        mongoDelta[key] = (mongoAfter[key] as number) - (mongoBefore[key] as number);
      }
      const redisDelta = {
        commands: redisAfter.commands - redisBefore.commands,
        opsPerSecDuring: Number(
          ((redisAfter.commands - redisBefore.commands) / Math.max(wallSeconds, 1)).toFixed(1),
        ),
        keyspaceHits: redisAfter.keyspaceHits - redisBefore.keyspaceHits,
        keyspaceMisses: redisAfter.keyspaceMisses - redisBefore.keyspaceMisses,
        usedMemoryMb: Number((redisAfter.usedMemory / (1024 * 1024)).toFixed(1)),
        /**
         * Which commands, not just how many. Without this, "V0 did 140 Redis ops/s" is a
         * number nobody can explain — and an unexplainable number in a load report is worse
         * than no number, because it looks like evidence.
         */
        topCommands: Object.entries(redisAfter.commandCalls)
          .map(([name, calls]) => ({
            name,
            calls: calls - (redisBefore.commandCalls[name] ?? 0),
          }))
          .filter((entry) => entry.calls > 0)
          .sort((a, b) => b.calls - a.calls)
          .slice(0, 6),
      };

      const rssSamples = samples.map((sample) => sample.api?.rssMb ?? 0).filter(Boolean);
      const apiStats = apiStart && apiEnd
        ? {
            coresUsed: Number(
              ((apiEnd.cpuSeconds - apiStart.cpuSeconds) / Math.max(wallSeconds, 1)).toFixed(2),
            ),
            cpuPctOfMachine: Number(
              (
                (100 * (apiEnd.cpuSeconds - apiStart.cpuSeconds)) /
                Math.max(wallSeconds, 1) /
                CORE_COUNT
              ).toFixed(1),
            ),
            rssStartMb: Number(apiStart.rssMb.toFixed(0)),
            rssEndMb: Number(apiEnd.rssMb.toFixed(0)),
            rssPeakMb: Number(Math.max(...rssSamples, apiEnd.rssMb).toFixed(0)),
          }
        : null;

      const avg = (values: number[]) =>
        values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
      const mongoCpu = samples
        .map((sample) => sample.docker?.["seatlock-mongo"]?.cpuPct)
        .filter((value): value is number => typeof value === "number");
      const redisCpu = samples
        .map((sample) => sample.docker?.["seatlock-redis"]?.cpuPct)
        .filter((value): value is number => typeof value === "number");

      const result: RunResult = {
        version: spec.label,
        strategy: spec.strategy,
        failMode: spec.failMode,
        note: spec.note,
        profile: entry.name,
        sectionId,
        capacity: entry.capacity,
        startedAt: new Date(wallStart).toISOString(),
        wallSeconds: Number(wallSeconds.toFixed(1)),
        quiesceMs,
        boot: health.reconcile,
        k6,
        reset: resetReport,
        endState,
        apiMetrics: {
          created: metricDelta(metricsBefore, metricsAfter, 'registration_attempts_total{result="created"}'),
          conflict: metricDelta(metricsBefore, metricsAfter, 'registration_attempts_total{result="conflict"}'),
          shed: metricDelta(metricsBefore, metricsAfter, 'registration_attempts_total{result="shed"}'),
          error: metricDelta(metricsBefore, metricsAfter, 'registration_attempts_total{result="error"}'),
          compensatedDuplicate: metricDelta(metricsBefore, metricsAfter, 'seat_compensations_total{reason="duplicate"}'),
          compensatedError: metricDelta(metricsBefore, metricsAfter, 'seat_compensations_total{reason="error"}'),
          redisAdmitted: metricDelta(metricsBefore, metricsAfter, 'redis_claims_total{result="admitted"}'),
          redisRejected: metricDelta(metricsBefore, metricsAfter, 'redis_claims_total{result="rejected"}'),
          redisBypassed: metricDelta(metricsBefore, metricsAfter, 'redis_claims_total{result="bypassed"}'),
          redisUnavailable: metricDelta(metricsBefore, metricsAfter, 'redis_claims_total{result="unavailable"}'),
          reconcileRepairsMongo: metricDelta(metricsBefore, metricsAfter, 'reconcile_repairs_total{store="mongo"}'),
          reconcileRepairsRedis: metricDelta(metricsBefore, metricsAfter, 'reconcile_repairs_total{store="redis"}'),
          // A sweep that declines is a decision, not silence: on the ramp this is the
          // number that shows the in-flight guard working instead of the sweep overselling.
          reconcileSkippedBusy: metricDelta(metricsBefore, metricsAfter, 'reconcile_skipped_total{reason="busy"}'),
          reconcileSkippedLeased: metricDelta(metricsBefore, metricsAfter, 'reconcile_skipped_total{reason="leased"}'),
        },
        mongo: mongoDelta,
        redis: redisDelta,
        api: apiStats,
        containers: {
          mongo: avg(mongoCpu)
            ? {
                cpuPct: Number(avg(mongoCpu)!.toFixed(1)),
                memMb: samples.find((sample) => sample.docker?.["seatlock-mongo"]?.memMb)?.docker?.[
                  "seatlock-mongo"
                ]?.memMb ?? 0,
              }
            : null,
          redis: avg(redisCpu)
            ? {
                cpuPct: Number(avg(redisCpu)!.toFixed(1)),
                memMb: samples.find((sample) => sample.docker?.["seatlock-redis"]?.memMb)?.docker?.[
                  "seatlock-redis"
                ]?.memMb ?? 0,
              }
            : null,
        },
        samples: samples.length,
      };

      const created = Number(result.k6.created ?? 0);
      const rows = endState.rows;
      const other = Number(result.k6.other ?? 0);
      log(
        `${spec.label} / ${entry.name}: done — created ${created} (rows ${rows}) ` +
          `conflict ${result.k6.conflict} p99 ${result.k6.p99_ms}ms ` +
          `oversold ${endState.oversoldSeats} ` +
          `drift ${endState.driftAbs} net ${endState.driftNet} ` +
          `repairs ${result.apiMetrics.reconcileRepairsMongo} ` +
          `declined ${result.apiMetrics.reconcileSkippedBusy} ` +
          `drain ${quiesceMs}ms` +
          // Loud on purpose: a run with non-contract statuses is not data, and the sooner
          // that is visible the less time is spent explaining a fake number.
          (other === 0 ? "" : `  !!! ${other} non-contract responses`),
      );

      await writeFile(outFile, JSON.stringify(result, null, 2), "utf8");
      results.push(result);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      log(`${spec.label} / ${entry.name}: FAILED — ${message.split("\n")[0]}`);
      const failure: RunResult = {
        version: spec.label,
        strategy: spec.strategy,
        failMode: spec.failMode,
        note: spec.note,
        profile: entry.name,
        startedAt: new Date().toISOString(),
        wallSeconds: 0,
        quiesceMs: 0,
        boot: null,
        k6: {},
        reset: resetReport,
        endState: await catalogueState(ctx.db),
        apiMetrics: {},
        mongo: {},
        redis: {
          commands: 0,
          opsPerSecDuring: 0,
          keyspaceHits: 0,
          keyspaceMisses: 0,
          usedMemoryMb: 0,
          topCommands: [],
        },
        api: null,
        containers: { mongo: null, redis: null },
        samples: 0,
        error: message.slice(0, 4000),
      };
      await writeFile(join(ctx.outDir, `${spec.label}-${entry.name}.failed.json`), JSON.stringify(failure, null, 2), "utf8");
      results.push(failure);
    } finally {
      if (fixture) await dropFixtures(ctx.db, ctx.redis, fixture);
      await stopApi(api);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function cell(value: unknown): string {
  if (value === null || value === undefined) return "—";
  return String(value);
}

async function writeSummary(outDir: string, results: RunResult[], meta: Record<string, unknown>) {
  await writeFile(join(outDir, "summary.json"), JSON.stringify({ meta, results }, null, 2), "utf8");

  const lines: string[] = [];
  lines.push(`# Campaign ${String(meta.stamp)}`);
  lines.push("");
  lines.push(`| | |`);
  lines.push(`|---|---|`);
  lines.push(`| k6 | ${cell(meta.k6)} |`);
  lines.push(`| host cores | ${cell(meta.cores)} |`);
  lines.push(`| token population | ${cell(meta.population)} |`);
  if (Array.isArray(meta.reused) && meta.reused.length > 0) {
    lines.push(`| carried over from an interrupted session | ${meta.reused.join(", ")} |`);
  }
  lines.push("");
  lines.push("## Outcomes");
  lines.push("");
  lines.push(
    "| version | profile | offered/s | answered/s | admitted/s | created | conflict | shed | other | p50 ms | p95 ms | p99 ms | fire spread ms | rows | oversold seats | drift |",
  );
  lines.push(
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const result of results) {
    const k6 = result.k6 as Record<string, number | undefined>;
    lines.push(
      `| ${result.version} | ${result.profile} | ${cell(k6.offered_rps_derived)} | ` +
        `${cell(k6.answered_rps)} | ${cell(k6.admitted_rps)} | ${cell(k6.created)} | ` +
        `${cell(k6.conflict)} | ${cell(k6.shed)} | ${cell(k6.other)} | ${cell(k6.p50_ms)} | ` +
        `${cell(k6.p95_ms)} | ${cell(k6.p99_ms)} | ${cell(k6.fire_spread_ms)} | ` +
        `${cell(result.endState.rows)} | ` +
        `${cell(result.endState.oversoldSeats)} | ${cell(result.endState.driftAbs)} |`,
    );
  }

  lines.push("");
  lines.push("## Where the work went");
  lines.push("");
  lines.push(
    "| version | profile | write conflicts | txn started | txn aborted | redis ops/s | redis commands | redis admitted | redis bypassed | api cores | api RSS peak MB | mongo CPU % | redis CPU % |",
  );
  lines.push(
    "|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|",
  );
  for (const result of results) {
    const mongo = result.mongo as Record<string, number | undefined>;
    const redis = result.redis;
    const apiMetrics = result.apiMetrics as Record<string, number | undefined>;
    const topCommands = redis.topCommands
      ?.map((entry) => `${entry.name}×${entry.calls}`)
      .join(" ");
    lines.push(
      `| ${result.version} | ${result.profile} | ${cell(mongo.writeConflicts)} | ` +
        `${cell(mongo.transactionsStarted)} | ${cell(mongo.transactionsAborted)} | ` +
        `${cell(redis.opsPerSecDuring)} | ${cell(topCommands || "-")} | ` +
        `${cell(apiMetrics.redisAdmitted)} | ${cell(apiMetrics.redisBypassed)} | ` +
        `${cell(result.api?.coresUsed)} | ${cell(result.api?.rssPeakMb)} | ` +
        `${cell(result.containers.mongo?.cpuPct)} | ${cell(result.containers.redis?.cpuPct)} |`,
    );
  }

  lines.push("");
  lines.push("## Cross-checks (k6 vs the API vs the database)");
  lines.push("");
  lines.push("| version | profile | k6 created | api created | db rows | k6 conflict | api conflict |");
  lines.push("|---|---|---:|---:|---:|---:|---:|");
  for (const result of results) {
    const k6 = result.k6 as Record<string, number | undefined>;
    const apiMetrics = result.apiMetrics as Record<string, number | undefined>;
    lines.push(
      `| ${result.version} | ${result.profile} | ${cell(k6.created)} | ${cell(apiMetrics.created)} | ` +
        `${cell(result.endState.rows)} | ${cell(k6.conflict)} | ${cell(apiMetrics.conflict)} |`,
    );
  }

  lines.push("");
  lines.push("## Run validity");
  lines.push("");
  lines.push("A run is only data if every response was part of the contract (201, 409, or 503).");
  lines.push("");
  lines.push("| version | profile | non-contract responses | verdict |");
  lines.push("|---|---|---:|---|");
  for (const result of results) {
    const k6 = result.k6 as Record<string, unknown>;
    const other = Number(k6.other ?? 0);
    const errors = (k6.errors ?? {}) as Record<string, number>;
    const breakdown = Object.entries(errors)
      .filter(([, count]) => Number(count) > 0)
      .map(([status, count]) => `${status}×${count}`)
      .join(" ");
    lines.push(
      `| ${result.version} | ${result.profile} | ${other} | ` +
        `${other === 0 ? "ok" : `INVALID — ${breakdown || "unclassified"}`} |`,
    );
  }

  const markdown = `${lines.join("\n")}\n`;
  await writeFile(join(outDir, "summary.md"), markdown, "utf8");
  log(`summary: ${join(outDir, "summary.md")}`);
  // eslint-disable-next-line no-console
  console.log(`\n${markdown}`);
}

// ---------------------------------------------------------------------------
// Preflight / main
// ---------------------------------------------------------------------------

async function preflight() {
  if (!existsSync(join(API_DIR, "dist", "main.js"))) {
    throw new Error("dist/main.js is missing — run `pnpm --filter @seatlock/api build`");
  }
  if (!existsSync(K6)) {
    throw new Error(`k6 not found at ${K6}; set K6=...`);
  }
  const running = await fetch(`${BASE}/api/v1/health`)
    .then((response) => response.ok)
    .catch(() => false);
  if (running) {
    throw new Error(
      `an API is already listening on :3001 — stop it first. The campaign owns that port ` +
        `because the version under test is selected by the API's environment, and two ` +
        `instances would also mean two reconcilers.`,
    );
  }
}

async function main(): Promise<void> {
  await preflight();

  const mongo = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await mongo.connect();
  const db = mongo.db();
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });

  try {
    await Promise.all([db.admin().command({ ping: 1 }), redis.ping()]);
    const sections = await db.collection("sections").countDocuments();
    if (sections < 100) throw new Error(`only ${sections} sections — run \`pnpm seed\``);

    const tokens = await mintTokens(db);
    log(`minted ${tokens.count} tokens (secret from ${tokens.source}) -> ${tokens.path}`);

    if (process.env.CAMPAIGN_TOKENS_ONLY === "1") {
      return;
    }

    const versionLabels = (process.env.CAMPAIGN_VERSIONS ?? "v0,v1,v1b,v2a")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const profiles = (process.env.CAMPAIGN_PROFILES ?? "herd,baseline,ramp,soak")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean) as Profile[];
    const soakVersions = (process.env.SOAK_VERSIONS ?? "v1b,v2a")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);

    for (const label of versionLabels) {
      if (!VERSIONS[label]) throw new Error(`unknown version ${label} (v0|v1|v1b|v2a|v2b)`);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    // An existing directory is reused rather than created: a resumed run must land in the
    // same artifact, not in a second one that has to be merged by hand.
    const outDir = process.env.CAMPAIGN_OUT_DIR
      ? resolve(ROOT, process.env.CAMPAIGN_OUT_DIR)
      : join(ROOT, "load", "results", `campaign-${stamp}`);
    await mkdir(outDir, { recursive: true });

    log(
      `campaign ${stamp}: versions=${versionLabels.join(",")} profiles=${profiles.join(",")} ` +
        `soak=${soakVersions.join(",")}`,
    );

    const ctx: RunContext = {
      db,
      redis,
      outDir,
      tokensPath: tokens.path,
      population: tokens.count,
      runId: stamp,
    };

    const results: RunResult[] = [];
    for (const label of versionLabels) {
      const spec = VERSIONS[label];
      for (const profile of profiles) {
        if (profile === "soak" && !soakVersions.includes(label)) continue;
        results.push(...(await runProfile(ctx, spec, profile)));
      }
    }

    await writeSummary(outDir, results, {
      stamp,
      k6: K6,
      cores: CORE_COUNT,
      population: tokens.count,
      versions: versionLabels,
      profiles,
      soakVersions,
      baselineRate: process.env.BASELINE_RATE ?? "200",
      baselineDuration: process.env.BASELINE_DURATION ?? "3m",
      soakRate: process.env.SOAK_RATE ?? "400",
      soakDuration: process.env.SOAK_DURATION ?? "10m",
      node: process.version,
      // Named, not counted: a reader of the artifact should be able to tell which arms were
      // measured in this session and which were carried over from one the host interrupted.
      reused: results
        .filter((result) => result.reused)
        .map((result) => `${result.version}-${result.profile}`),
    });

    // Leave the catalogue as the seed left it: no rows, counters zero, no gate keys.
    const cleared = await reset(db, redis);
    log(`final reset: removed ${cleared.deletedRegistrations} rows, ${cleared.deletedKeys} Redis keys`);
  } finally {
    redis.disconnect();
    await mongo.close();
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`\ncampaign FAILED: ${(err as Error)?.message ?? err}`);
  process.exitCode = 1;
});
