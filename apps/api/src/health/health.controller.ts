import { Controller, Get, Inject } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { Connection } from "mongoose";
import type Redis from "ioredis";
import { REDIS } from "../infra/redis.module";

/** Liveness probe used by the spike and by k6 smoke. */
@Controller("health")
export class HealthController {
  constructor(
    @InjectConnection() private readonly mongo: Connection,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly config: ConfigService,
  ) {}

  @Get()
  async check() {
    const [mongo, redis] = await Promise.all([
      this.mongo.db
        .admin()
        .ping()
        .then(() => "ok")
        .catch((err: Error) => `error: ${err.message}`),
      this.redis
        .ping()
        .then((reply) => (reply === "PONG" ? "ok" : `unexpected: ${reply}`))
        .catch((err: Error) => `error: ${err.message}`),
    ]);

    return {
      status: mongo === "ok" && redis === "ok" ? "ok" : "degraded",
      mongo,
      redis,
      strategy: this.config.get<string>("SEAT_STRATEGY"),
    };
  }
}
