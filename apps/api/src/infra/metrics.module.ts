import { Controller, Get, Header } from "@nestjs/common";
import { Injectable, Module } from "@nestjs/common";
import { Counter, collectDefaultMetrics, Registry } from "prom-client";

/** Metric names follow PLAN §16 C — the naming contract for every version's run. */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly attempts = new Counter({
    name: "registration_attempts_total",
    help: "Seat-claim attempts by result",
    labelNames: ["result"] as const,
    registers: [this.registry],
  });

  /**
   * V1b/V2 hold a seat before the row exists, so a failed insert has to give it back.
   * Counted separately from attempts: an attempt can be a conflict *and* a compensation,
   * and the gap between the two is the price of not using a transaction.
   */
  readonly compensations = new Counter({
    name: "seat_compensations_total",
    help: "Held seats released because the registration was not committed",
    labelNames: ["reason"] as const,
    registers: [this.registry],
  });

  /**
   * V2's admission gate. `admitted`/`rejected` are PLAN §16 C; `bypassed` (fail-open)
   * and `unavailable` (fail-closed) are this build's additions, and they are the pair
   * that tells you Redis is degraded rather than the section being full.
   */
  readonly redisClaims = new Counter({
    name: "redis_claims_total",
    help: "V2 Lua admission-gate decisions, including the degraded paths",
    labelNames: ["result"] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }

  count(result: "created" | "conflict" | "shed" | "error") {
    this.attempts.inc({ result });
  }

  redisClaim(result: "admitted" | "rejected" | "bypassed" | "unavailable") {
    this.redisClaims.inc({ result });
  }

  compensate(reason: "duplicate" | "error") {
    this.compensations.inc({ reason });
  }

  render() {
    return this.registry.metrics();
  }
}

@Controller("metrics")
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header("Content-Type", "text/plain")
  scrape() {
    return this.metrics.render();
  }
}

@Module({
  controllers: [MetricsController],
  providers: [MetricsService],
  exports: [MetricsService],
})
export class MetricsModule {}
