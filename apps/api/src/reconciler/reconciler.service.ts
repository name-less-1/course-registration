import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { SeatStrategy } from "@seatlock/shared";
import { REDIS } from "../infra/redis.module";
import { MetricsService } from "../infra/metrics.module";
import { InFlightClaims } from "../infra/in-flight-claims";
import { Section, SectionDocument } from "../sections/section.schema";
import {
  Registration,
  RegistrationDocument,
} from "../registrations/registration.schema";
import {
  SEAT_CAPACITY_KEY_PREFIX,
  SEAT_KEY_PREFIX,
} from "../registrations/seat-gate.service";
import { ReconcileMode, ReconcileReport } from "./reconcile-report";

/** Long enough for a count plus two writes, short enough that a dead instance frees it. */
const LEASE_TTL_MS = 10_000;

const LEASE_PREFIX = "seatlock:reconcile:";

interface SectionSnapshot {
  _id: Types.ObjectId;
  capacity: number;
  seatsBooked?: number;
  updatedAt?: Date;
}

interface Plan {
  counter: boolean;
  budget: boolean;
  seed: boolean;
}

type Outcome =
  | "repaired"
  | "budget"
  | "busy"
  | "leased"
  | "gone"
  | "unchanged";

interface RepairResult {
  kind: Outcome;
  budgetWritten: boolean;
  /**
   * The pass decided it could not judge this section (a claim in flight, another instance's
   * lease, or the section vanished). Nothing was wrong with it; it was simply not provable
   * yet, so it is excluded from the drift figures.
   */
  declined: boolean;
}

/**
 * The reconciler (PLAN §6, ADR-0002).
 *
 * `registrations` is the truth and `sections.seatsBooked` is a cache of
 * `countDocuments({ sectionId, status: "active" })`. Every strategy maintains that cache
 * on the claim path; this is the only code that *rebuilds* it, which is what makes V1b's
 * accepted leak (a crash between the atomic guard and the insert) bounded instead of
 * permanent, and what repairs the V2 budget after a crash between the Lua DECR and the
 * Mongo commit.
 *
 * Two passes, and the difference between them is the whole argument:
 *
 *   boot   Full rebuild, before the HTTP server accepts a single claim (`Nest` awaits
 *          `onApplicationBootstrap` before `listen` resolves). Nothing is in flight in
 *          this process, so the counter is set to the count unconditionally. This is the
 *          pass that closes a crash leak, and it closes it in about a second instead of
 *          waiting for the first sweep.
 *
 *   sweep  Every RECONCILE_INTERVAL_MS. A claim that has incremented the counter but not
 *          yet inserted its row is indistinguishable from a leak by reading the two
 *          collections, so a sweep only lowers a counter when it can prove the section has
 *          stopped moving. Three guards, strongest first:
 *
 *            1. A section that has not been still since this pass took its count is busy:
 *               either a claim is running on it now, or one finished after the count was
 *               taken, in which case its row may have landed after the read. The gauge and
 *               completion counter in `InFlightClaims` are the exact form of the fact the
 *               other two guards approximate.
 *            2. A section a claim touched inside RECONCILE_QUIESCENCE_MS is busy. This is a
 *               time proxy for (1) that also covers another instance, but only while
 *               latency stays below the window: on the ramp profile p99 reached 7.4 s
 *               against a 5 s window, sweeps drove the counter *below* the row count
 *               (net -447 over 30 sections in the controlled arm) and V1b/V2a oversold 71
 *               and 29 seats (ADR-0003 amendment). A proxy that latency invalidates is not
 *               a guard, so it is now the second line rather than the only one.
 *            3. The write is a compare-and-set on `(seatsBooked, updatedAt)`, so a claim
 *               that lands between the read and the write aborts the repair.
 *
 *          Lowering a counter under a live claim is the one direction that could oversell;
 *          raising it never can, so raising is unconditional.
 *
 * The lease is per section (`SET NX PX`), released with a compare-and-delete so a pass
 * that overran its TTL cannot delete the next pass's lease.
 *
 * Guarantee, stated the way PLAN §6 asks for it: *the counter and the gate converge to
 * the truth within one interval after the last in-flight request settles; a crash is
 * repaired at boot, before registration traffic is served.*
 */
@Injectable()
export class ReconcilerService
  implements OnApplicationBootstrap, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger("Reconciler");
  private readonly intervalMs: number;
  private readonly quiescenceMs: number;
  private readonly strategy: SeatStrategy;
  private timer?: NodeJS.Timeout;
  private running?: Promise<ReconcileReport>;
  private last: ReconcileReport | null = null;
  /** One warning per outage, not one per section inside the outage. */
  private warnedNoRedis = false;

  constructor(
    @InjectModel(Section.name)
    private readonly sections: Model<SectionDocument>,
    @InjectModel(Registration.name)
    private readonly registrations: Model<RegistrationDocument>,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly metrics: MetricsService,
    private readonly inFlight: InFlightClaims,
    config: ConfigService,
  ) {
    this.intervalMs = config.getOrThrow<number>("RECONCILE_INTERVAL_MS");
    this.quiescenceMs = config.getOrThrow<number>("RECONCILE_QUIESCENCE_MS");
    this.strategy = config.getOrThrow<SeatStrategy>("SEAT_STRATEGY");
  }

  onModuleInit(): void {
    this.redis.defineCommand("reconcilerRelease", {
      numberOfKeys: 1,
      lua: `
        if redis.call('GET', KEYS[1]) == ARGV[1] then
          return redis.call('DEL', KEYS[1])
        end
        return 0
      `,
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.run("boot");
    } catch (err) {
      // Refusing to boot on a transient Mongo blip would be worse than booting with a
      // stale counter: a claim needs Mongo too, so it fails either way. The next sweep
      // retries, and the failure is loud and counted.
      this.logger.error(
        `boot rebuild failed (${message(err)}) - the first sweep will retry`,
      );
    }

    this.timer = setInterval(() => {
      void this.run("sweep").catch((err: unknown) => {
        this.logger.error(`sweep failed: ${message(err)}`);
      });
    }, this.intervalMs);
    // A reconcile timer must never be the reason a process stays alive.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get status() {
    return {
      intervalMs: this.intervalMs,
      quiescenceMs: this.quiescenceMs,
      strategy: this.strategy,
      last: this.last,
    };
  }

  /** One pass. A caller that arrives during a pass shares it instead of queueing one. */
  async run(mode: ReconcileMode): Promise<ReconcileReport> {
    if (this.running) return this.running;

    const startedAt = Date.now();
    const pass = (async () => {
      const report = await this.reconcile(mode);
      this.last = report;
      this.metrics.reconciled(report, "ok");
      return report;
    })();

    this.running = pass;
    try {
      return await pass;
    } catch (err) {
      this.metrics.reconcileFailed(mode, Date.now() - startedAt);
      throw err;
    } finally {
      // Only the pass that owns the slot may clear it.
      if (this.running === pass) this.running = undefined;
    }
  }

  private async reconcile(mode: ReconcileMode): Promise<ReconcileReport> {
    const startedAt = new Date();
    // Taken *before* the count, on purpose: a claim that finishes while the aggregation is
    // running lands its row after the count was snapshotted, so its section is not settled
    // even though nothing is in flight by the time the pass reaches it.
    const settledAt = this.inFlight.completionsBySection();
    const activeBySection = await this.activeBySection();
    const sections = await this.sections
      .find({}, { capacity: 1, seatsBooked: 1, updatedAt: 1 })
      .lean<SectionSnapshot[]>();
    const budgets = await this.readBudgets(sections);

    const report: ReconcileReport = {
      mode,
      sections: sections.length,
      seatsBookedDrift: 0,
      redisDrift: 0,
      redisWrites: 0,
      repairedSections: 0,
      skippedBusy: 0,
      skippedLeased: 0,
      redis: budgets ? "read" : "unavailable",
      durationMs: 0,
      startedAt: startedAt.toISOString(),
    };

    for (const section of sections) {
      const id = String(section._id);
      const truth = activeBySection.get(id) ?? 0;
      const counter = section.seatsBooked ?? 0;
      const expectedBudget = Math.max(0, section.capacity - truth);
      const budget = budgets?.get(id);

      // The budget belongs to V2. Rebuilding keys no other strategy reads would only
      // give V0/V1/V1b a dependency their design says they do not have.
      const gateInUse = this.strategy === "v2" && budgets !== undefined;

      const plan: Plan = {
        counter: counter !== truth,
        // A missing key is not drift: the gate seeds it on demand. Writing 200 keys every
        // 30 s to prove they exist would be load for the observer's benefit only. At boot
        // it is exactly the rebuild PLAN §6 rule 2 asks for.
        budget:
          gateInUse &&
          budget !== null &&
          budget !== undefined &&
          budget !== expectedBudget,
        seed: gateInUse && mode === "boot" && budget === null,
      };

      // Drift this pass believes it saw, counted only if it was allowed to act on it.
      let counterDrift = 0;
      let budgetDrift = 0;
      if (plan.counter) counterDrift = Math.abs(truth - counter);
      if (plan.budget && budget !== null && budget !== undefined) {
        budgetDrift = Math.abs(expectedBudget - budget);
      }
      if (!plan.counter && !plan.budget && !plan.seed) continue;

      const outcome = await this.repair(section, truth, plan, mode, settledAt);
      if (outcome.budgetWritten) report.redisWrites += 1;
      switch (outcome.kind) {
        case "repaired":
          report.repairedSections += 1;
          break;
        case "busy":
          report.skippedBusy += 1;
          break;
        case "leased":
          report.skippedLeased += 1;
          break;
        default:
          break;
      }

      // Drift is only counted for a section the pass could actually judge. A counter that
      // is high because a claim is still inserting is not drift, and reporting it as drift
      // would make the number that proves health the loudest thing in a healthy system.
      if (outcome.declined) continue;
      report.seatsBookedDrift += counterDrift;
      report.redisDrift += budgetDrift;
    }

    report.durationMs = Date.now() - startedAt.getTime();

    const summary =
      `mode=${mode} sections=${report.sections} repaired=${report.repairedSections} ` +
      `drift=${report.seatsBookedDrift} redis_drift=${report.redisDrift} ` +
      `redis_writes=${report.redisWrites} busy=${report.skippedBusy} ` +
      `leased=${report.skippedLeased} ${report.durationMs}ms`;

    // A clean sweep is not news. Drift is, because it is the number the report cites.
    if (report.repairedSections > 0 || report.redisDrift > 0) {
      this.logger.warn(summary);
    } else {
      this.logger.log(summary);
    }

    return report;
  }

  /**
   * Rewrite one section. Anything that could lower the counter needs a section that has been
   * still since the count was taken - nothing in flight, nothing finished since - plus the
   * quiet window and a compare-and-set. Anything that raises it is safe and goes in
   * unguarded.
   */
  private async repair(
    section: SectionSnapshot,
    truth: number,
    plan: Plan,
    mode: ReconcileMode,
    settledAt: Map<string, number>,
  ): Promise<RepairResult> {
    const id = String(section._id);

    // Everything below writes a value derived from `truth`, and `truth` is only the whole
    // truth once the section has been still since the count. Cheapest of the guards, and
    // the only exact one.
    if (mode === "sweep" && !this.inFlight.settledSince(id, settledAt)) {
      return { kind: "busy", budgetWritten: false, declined: true };
    }

    const lease = await this.acquire(id);
    if (lease === "held") {
      return { kind: "leased", budgetWritten: false, declined: true };
    }

    try {
      // Re-read under the lease: the CAS below must compare against the document as it
      // is now, not as the pass found it.
      const current = await this.sections
        .findById(section._id, { capacity: 1, seatsBooked: 1, updatedAt: 1 })
        .lean<SectionSnapshot>();
      if (!current) return { kind: "gone", budgetWritten: false, declined: true };

      const observed = current.seatsBooked ?? 0;
      let repaired = false;

      if (observed !== truth) {
        const raising = truth > observed;
        if (!raising && mode === "sweep") {
          // Checked as late as it can be: `enter()` runs before the claim's first write,
          // so a claim admitted after this pass took its count is visible here, and one
          // admitted after this line cannot have its increment erased - the claim's own
          // write moves `updatedAt`, which the CAS below compares against.
          if (!this.inFlight.settledSince(id, settledAt)) {
            return { kind: "busy", budgetWritten: false, declined: true };
          }
          if (!this.quiet(current.updatedAt)) {
            // A claim touched this counter within the quiet window and may not have
            // inserted its row yet - in this process or, where the gauge cannot see, in
            // another one. Reclaiming it here is exactly the oversell direction.
            return { kind: "busy", budgetWritten: false, declined: true };
          }
        }

        const write = await this.sections.updateOne(
          raising
            ? { _id: current._id }
            : {
                _id: current._id,
                seatsBooked: observed,
                updatedAt: current.updatedAt,
              },
          { $set: { seatsBooked: truth } },
        );
        if (write.modifiedCount !== 1) {
          // A claim moved the counter between the read and the write. Nothing is wrong:
          // the counter still counts everything it was asked to, and the next pass sees
          // the section at rest.
          return { kind: "busy", budgetWritten: false, declined: true };
        }

        repaired = true;
        this.logger.warn(
          `drift repaired section=${id} seatsBooked ${observed} -> ${truth} (${mode})`,
        );
      }

      const needBudget = repaired || plan.budget || plan.seed;
      // The budget is `capacity - truth`, so a count taken while a claim is in flight is an
      // over-estimate of what is left. Writing it would hand the gate back a seat it has
      // already given out, which is the same oversell in the other store.
      if (needBudget && mode === "sweep" && !this.inFlight.settledSince(id, settledAt)) {
        return {
          kind: repaired ? "repaired" : "busy",
          budgetWritten: false,
          declined: !repaired,
        };
      }
      const budgetWritten = needBudget
        ? await this.writeBudget(current, truth)
        : false;

      if (repaired) {
        return { kind: "repaired", budgetWritten, declined: false };
      }
      return {
        kind: budgetWritten ? "budget" : "unchanged",
        budgetWritten,
        declined: false,
      };
    } finally {
      if (lease !== "unavailable") await this.release(id, lease);
    }
  }

  /** `capacity - active`, from the count this pass already took. Never from the wire. */
  private async writeBudget(
    section: SectionSnapshot,
    truth: number,
  ): Promise<boolean> {
    if (this.strategy !== "v2") return false;
    if (this.redis.status !== "ready") {
      this.noteNoRedis("budget not rebuilt");
      return false;
    }

    const id = String(section._id);
    const remaining = Math.max(0, section.capacity - truth);
    try {
      await this.redis
        .multi()
        .set(`${SEAT_KEY_PREFIX}${id}`, remaining)
        .set(`${SEAT_CAPACITY_KEY_PREFIX}${id}`, section.capacity)
        .exec();
      return true;
    } catch (err) {
      this.noteNoRedis(`budget not rebuilt: ${message(err)}`);
      return false;
    }
  }

  /**
   * A per-section lease. Two reconcilers must not repair the same section at once: the
   * second one's count is older than the first one's write, which is the same clobber the
   * CAS prevents against claims.
   */
  private async acquire(
    id: string,
  ): Promise<string | "held" | "unavailable"> {
    if (this.redis.status !== "ready") {
      this.noteNoRedis("reconciling without a lease");
      return "unavailable";
    }
    const token = randomUUID();
    try {
      const reply = await this.redis.set(
        `${LEASE_PREFIX}${id}`,
        token,
        "PX",
        LEASE_TTL_MS,
        "NX",
      );
      return reply === "OK" ? token : "held";
    } catch (err) {
      // Without Redis there is no lease and no gate. Mongo is the truth, so repairing it
      // without a lease is still the right move: two instances repairing at once is no
      // worse than the drift they are repairing.
      this.noteNoRedis(`lease unavailable: ${message(err)}`);
      return "unavailable";
    }
  }

  private async release(id: string, token: string): Promise<void> {
    try {
      await (
        this.redis as unknown as {
          reconcilerRelease(key: string, token: string): Promise<number>;
        }
      ).reconcilerRelease(`${LEASE_PREFIX}${id}`, token);
    } catch (err) {
      // The TTL covers this: the lease dies on its own in LEASE_TTL_MS.
      this.logger.debug(`lease release failed section=${id}: ${message(err)}`);
    }
  }

  /** One aggregate instead of a count per section: 200 sections, one round trip. */
  private async activeBySection(): Promise<Map<string, number>> {
    const rows = await this.registrations.aggregate<{
      _id: Types.ObjectId;
      active: number;
    }>([
      { $match: { status: "active" } },
      { $group: { _id: "$sectionId", active: { $sum: 1 } } },
    ]);
    return new Map(rows.map((row) => [String(row._id), row.active]));
  }

  /** `mget` in one round trip; `null` means the key does not exist, `undefined` no Redis. */
  private async readBudgets(
    sections: SectionSnapshot[],
  ): Promise<Map<string, number | null> | undefined> {
    if (sections.length === 0) return new Map();
    if (this.redis.status !== "ready") {
      this.noteNoRedis("Redis unavailable");
      return undefined;
    }
    try {
      const values = await this.redis.mget(
        sections.map((section) => `${SEAT_KEY_PREFIX}${String(section._id)}`),
      );
      const budgets = new Map<string, number | null>();
      sections.forEach((section, index) => {
        const raw = values[index];
        budgets.set(
          String(section._id),
          raw === null || raw === undefined ? null : Number(raw),
        );
      });
      return budgets;
    } catch (err) {
      this.noteNoRedis(`budget read failed: ${message(err)}`);
      return undefined;
    }
  }

  private quiet(updatedAt: Date | undefined): boolean {
    if (!updatedAt) return true;
    return Date.now() - updatedAt.getTime() >= this.quiescenceMs;
  }

  private noteNoRedis(what: string): void {
    if (this.warnedNoRedis) return;
    this.warnedNoRedis = true;
    this.logger.warn(`${what} - Redis is ${this.redis.status}; Mongo is still repaired`);
  }
}

function message(err: unknown): string {
  return String((err as Error)?.message ?? err).split("\n")[0].trim();
}
