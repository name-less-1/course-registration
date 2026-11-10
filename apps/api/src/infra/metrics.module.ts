import { Controller, Get, Header } from "@nestjs/common";
import { Injectable, Module } from "@nestjs/common";
import {
  Counter,
  Gauge,
  Histogram,
  collectDefaultMetrics,
  Registry,
} from "prom-client";
import type { ReconcileMode, ReconcileReport } from "../reconciler/reconcile-report";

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

  /**
   * PLAN §16 C. `reconcile_drift` is a gauge, not a counter, because the number that
   * matters is "how wrong are we *now*", and a counter of drift events would keep
   * climbing after the repair that ended them.
   */
  readonly reconcileDrift = new Gauge({
    name: "reconcile_drift",
    help: "Seats of drift seen at the start of the last reconcile pass, by store",
    labelNames: ["store"] as const,
    registers: [this.registry],
  });

  readonly reconcileRepairs = new Counter({
    name: "reconcile_repairs_total",
    help: "Counter rebuilds performed by the reconciler, by store",
    labelNames: ["store"] as const,
    registers: [this.registry],
  });

  readonly reconcileDuration = new Histogram({
    name: "reconcile_duration_seconds",
    help: "Wall time of one reconcile pass",
    labelNames: ["mode"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  /**
   * Claims this process is executing right now. A gauge, because the number that matters
   * is the current one; it is also the reading that explains a `skipped_total{reason="busy"}`.
   */
  readonly claimsInFlight = new Gauge({
    name: "seat_claims_in_flight",
    help: "Claims currently executing in this process",
    registers: [this.registry],
  });

  /**
   * Repairs a pass declined to make, by reason. Not drift: nothing was wrong with section
   * or counter, the pass simply could not prove that yet. Counted so a sweep that
   * declines is visible as a decision rather than as silence.
   */
  readonly reconcileSkipped = new Counter({
    name: "reconcile_skipped_total",
    help: "Sections a reconcile pass left alone, by reason",
    labelNames: ["reason"] as const,
    registers: [this.registry],
  });

  /**
   * Not in PLAN §16 C, and the one metric that makes the other three trustworthy: a
   * drift of zero is only good news if passes are actually running.
   */
  readonly reconcileRuns = new Counter({
    name: "reconcile_runs_total",
    help: "Reconcile passes by mode and outcome",
    labelNames: ["mode", "result"] as const,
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

  reconciled(report: ReconcileReport, result: "ok" | "error") {
    this.reconcileRuns.inc({ mode: report.mode, result });
    this.reconcileDuration.observe({ mode: report.mode }, report.durationMs / 1000);
    if (result !== "ok") return;

    this.reconcileDrift.set({ store: "mongo" }, report.seatsBookedDrift);
    this.reconcileDrift.set({ store: "redis" }, report.redisDrift);
    this.reconcileRepairs.inc({ store: "mongo" }, report.repairedSections);
    this.reconcileRepairs.inc({ store: "redis" }, report.redisWrites);
    this.reconcileSkipped.inc({ reason: "busy" }, report.skippedBusy);
    this.reconcileSkipped.inc({ reason: "leased" }, report.skippedLeased);
  }

  /** A pass that threw. Counted so "no drift" can never mean "no passes". */
  reconcileFailed(mode: ReconcileMode, durationMs: number) {
    this.reconcileRuns.inc({ mode, result: "error" });
    this.reconcileDuration.observe({ mode }, durationMs / 1000);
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
