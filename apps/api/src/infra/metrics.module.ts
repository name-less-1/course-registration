import { Controller, Get, Header } from "@nestjs/common";
import { Injectable, Module } from "@nestjs/common";
import { Counter, collectDefaultMetrics, Registry } from "prom-client";

/** Metric names follow README §16 C — the naming contract for every version's run. */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly attempts = new Counter({
    name: "registration_attempts_total",
    help: "Seat-claim attempts by result",
    labelNames: ["result"] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }

  count(result: "created" | "conflict" | "error") {
    this.attempts.inc({ result });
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
