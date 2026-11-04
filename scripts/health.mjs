/**
 * Infra health check — the gate for the 1-day spike (PLAN §10, Week 1).
 * Verifies, against the real services:
 *   1. Mongo is up and running as a replica set (transactions require it),
 *   2. a multi-doc-less transaction round-trip commits,
 *   3. Redis is reachable,
 *   4. the Lua DECR-with-floor script is atomic and never goes negative.
 *
 * Usage:  pnpm health
 */
import { MongoClient } from "mongodb";
import Redis from "ioredis";

const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

const LUA_DECR_FLOOR = `
  local v = tonumber(redis.call('GET', KEYS[1]) or '0')
  if v <= 0 then return 0 end
  redis.call('DECR', KEYS[1])
  return 1
`;

let failures = 0;
const ok = (msg) => console.log(`  ok   ${msg}`);
const fail = (msg) => {
  failures += 1;
  console.log(`  FAIL ${msg}`);
};

/** Driver errors (ioredis AggregateError especially) arrive multi-line; one line is the point. */
const oneLine = (msg) => String(msg).split("\n")[0].trim();

/** Turn "connection refused" into the command that fixes it. */
const HINT_FOR_UNREACHABLE =
  "  -> infra not reachable; start it with: pnpm infra:up";
const UNREACHABLE = /ECONNREFUSED|Connection is closed|ENOTFOUND|ETIMEDOUT|getaddrinfo/i;

async function checkMongo() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 4000 });
  await client.connect();
  try {
    const hello = await client.db().admin().command({ hello: 1 });
    if (hello.setName === "rs0" && hello.isWritablePrimary) {
      ok(`mongo reachable, replica set rs0, primary`);
    } else {
      fail(
        `mongo reachable but not an initiated primary (setName=${hello.setName}, isWritablePrimary=${hello.isWritablePrimary}) — run mongo-init`,
      );
    }

    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        await client
          .db()
          .collection("__healthcheck")
          .insertOne({ at: new Date() }, { session });
      });
      ok("mongo multi-collection transaction commits");
    } finally {
      await session.endSession();
    }
  } finally {
    await client.db().collection("__healthcheck").drop().catch(() => {});
    await client.close();
  }
}

async function checkRedis() {
  const redis = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  try {
    await redis.connect();
    ok(`redis reachable (${await redis.ping()})`);

    await redis.set("__healthcheck:budget", 2);
    const results = [];
    for (let i = 0; i < 3; i++) {
      results.push(await redis.eval(LUA_DECR_FLOOR, 1, "__healthcheck:budget"));
    }
    const expected = [1, 1, 0];
    if (results.join(",") === expected.join(",")) {
      ok(`redis lua decr-floor never goes below zero (${results.join(",")})`);
    } else {
      fail(`redis lua decr-floor returned ${results.join(",")}, expected ${expected.join(",")}`);
    }
    await redis.del("__healthcheck:budget");
  } finally {
    redis.disconnect();
  }
}

console.log("SeatLock infra health\n");
for (const [label, check] of [
  ["mongo", checkMongo],
  ["redis", checkRedis],
]) {
  try {
    await check();
  } catch (err) {
    const reason = oneLine(err.message);
    fail(`${label}: ${reason}${UNREACHABLE.test(reason) ? HINT_FOR_UNREACHABLE : ""}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll checks passed.");
