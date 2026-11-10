import { z } from "zod";

/** Environment contract. The app refuses to start on a bad env instead of failing at runtime. */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3001),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),

  MONGO_URI: z
    .string()
    .default(
      "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true",
    ),
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),

  JWT_ACCESS_SECRET: z.string().default("dev-access-secret"),
  JWT_REFRESH_SECRET: z.string().default("dev-refresh-secret"),
  JWT_ACCESS_TTL: z.string().default("15m"),
  JWT_REFRESH_TTL: z.string().default("7d"),

  /** Seat-claim implementation under test: v0 | v1 | v1b | v2 (PLAN §5). */
  SEAT_STRATEGY: z.enum(["v0", "v1", "v1b", "v2"]).default("v0"),
  /**
   * V2's Redis fail mode (see seat-gate.service.ts).
   *   open   (V2a) - gate bypassed, claims fall through to V1b: throughput degrades.
   *   closed (V2b) - claims shed with 503: registration is down, loudly.
   */
  SEAT_FAIL_MODE: z.enum(["open", "closed"]).default("open"),
  /** Chaos flag (PLAN §8): kill after Redis DECR, before Mongo commit. */
  FAIL_AFTER_REDIS_DECR: z
    .string()
    .default("0")
    .transform((v) => v === "1"),
  /**
   * Chaos flag (PLAN §8, ADR-0002): kill between V1b's atomic guard and the insert — the
   * one leak V1b accepts, because only the reconciler can close it.
   */
  FAIL_AFTER_GUARD: z
    .string()
    .default("0")
    .transform((v) => v === "1"),
  /**
   * Chaos flag (PLAN §8, chaos #2): kill after the registration row is committed and before
   * the response is written. Nothing leaks — the point is that exactly-once survives a client
   * that never learned it won.
   */
  FAIL_AFTER_COMMIT: z
    .string()
    .default("0")
    .transform((v) => v === "1"),

  RECONCILE_INTERVAL_MS: z.coerce.number().default(30_000),
  /**
   * How long a section must have been untouched before a sweep may *lower* its counter.
   * A claim increments the counter first and inserts its row second, so during that gap
   * the section is indistinguishable from one that leaked a seat. The gap is a single
   * document write; the window only has to be longer than that.
   */
  RECONCILE_QUIESCENCE_MS: z.coerce.number().default(5_000),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  return envSchema.parse(raw);
}
