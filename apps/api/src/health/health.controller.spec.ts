import type { Connection } from "mongoose";
import type Redis from "ioredis";
import { HealthController } from "./health.controller";

/**
 * The readiness probe, with the failure that chaos #3 found.
 *
 * A store that does not answer must not make the probe hang: with Redis stopped, `ping()` sits
 * in ioredis's offline queue until the connection returns, so an unbounded await blocked for the
 * whole outage — the exact window in which an orchestrator is asking whether the instance is
 * alive. These tests pin the bound, the degraded status and the gate state that goes with it.
 */

function controller(options: { redis: Promise<never> | Promise<string>; strategy?: string }) {
  const mongo = {
    db: { admin: () => ({ ping: () => Promise.resolve() }) },
  } as unknown as Connection;

  const redis = {
    ping: () => options.redis,
  } as unknown as Redis;

  const config = {
    get: (key: string) =>
      key === "SEAT_STRATEGY" ? (options.strategy ?? "v2") : "open",
  } as never;

  const reconciler = {
    status: { intervalMs: 30_000, quiescenceMs: 5_000, last: null },
  } as never;

  return new HealthController(mongo, redis, config, reconciler);
}

describe("health", () => {
  it("answers within the bound when Redis never replies", async () => {
    const startedAt = Date.now();
    const health = await controller({ redis: new Promise<never>(() => {}) }).check();
    const elapsed = Date.now() - startedAt;

    expect(health.redis).toBe("error: no answer in 500ms");
    expect(health.status).toBe("degraded");
    // The point is the bound, not the exact wording: anything close to a request timeout is a
    // probe an orchestrator has already given up on.
    expect(elapsed).toBeLessThan(2_000);
  });

  it("reports the gate state for the outage instead of only the store", async () => {
    const health = await controller({
      redis: Promise.reject(new Error("connect ECONNREFUSED")),
    }).check();

    expect(health.redis).toBe("error: connect ECONNREFUSED");
    // Fail-open still registers; the health check has to say which of the two happened.
    expect(health.gate).toEqual({ mode: "open", state: "bypassed" });
  });

  it("is ok, and the gate is active, when both stores answer", async () => {
    const health = await controller({ redis: Promise.resolve("PONG") }).check();

    expect(health).toMatchObject({ status: "ok", mongo: "ok", redis: "ok" });
    expect(health.gate).toEqual({ mode: "open", state: "active" });
  });
});
