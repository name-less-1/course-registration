import { z } from "zod";

/** Environment contract. The app refuses to start on a bad env instead of failing at runtime. */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3001),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),

  MONGO_URI: z
    .string()
    .default(
      "mongodb://localhost:27017/seatlock?replicaSet=rs0&directConnection=true",
    ),
  REDIS_URL: z.string().default("redis://localhost:6379"),

  JWT_ACCESS_SECRET: z.string().default("dev-access-secret"),
  JWT_REFRESH_SECRET: z.string().default("dev-refresh-secret"),
  JWT_ACCESS_TTL: z.string().default("15m"),
  JWT_REFRESH_TTL: z.string().default("7d"),

  /** Seat-claim implementation under test: v0 | v1 | v1b | v2 (README §5). */
  SEAT_STRATEGY: z.enum(["v0", "v1", "v1b", "v2"]).default("v0"),
  /** Chaos flag (README §8): kill after Redis DECR, before Mongo commit. */
  FAIL_AFTER_REDIS_DECR: z
    .string()
    .default("0")
    .transform((v) => v === "1"),

  RECONCILE_INTERVAL_MS: z.coerce.number().default(30_000),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  return envSchema.parse(raw);
}
