import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import type Redis from "ioredis";
import { REDIS } from "../infra/redis.module";
import { Section, SectionDocument } from "../sections/section.schema";

/** What the gate decided for one claim. */
export type GateResult = "admitted" | "rejected" | "bypassed" | "unavailable";

export interface GateDecision {
  result: GateResult;
  /** Why the gate was not consulted — for the log line, null when it was. */
  reason?: string;
}

/**
 * V2 — the Redis admission gate (PLAN §5).
 *
 * Redis holds a per-section *budget* of remaining seats; the Lua script decrements it
 * with a floor at zero, so an over-subscribed section is rejected without touching Mongo.
 * This is the seat counter the project description mandates ("Redis with atomic
 * operations or Lua scripts ... never a naive read-modify-write loop"): the read, the
 * comparison and the decrement happen inside one script, so no two claimants can both
 * observe the last seat.
 *
 * The gate is an *optimisation*, not the source of truth. Mongo plus the V1b guard still
 * decides who wins, which is what makes both failure modes defensible:
 *
 *   SEAT_FAIL_MODE=open   (V2a) — Redis unavailable: log, count `bypassed`, fall through
 *                                 to V1b. Throughput degrades to V1b's; correctness does
 *                                 not. Nothing on the Redis path can deny a seat that
 *                                 exists, or grant one that does not.
 *   SEAT_FAIL_MODE=closed (V2b) — Redis unavailable: shed the claim with a 503, counted
 *                                 as `unavailable`. Loud, visible, and it takes
 *                                 registration down — which is the honest price of not
 *                                 trusting a degraded cache.
 *
 * Keys per section (both seeded lazily from Mongo, so a cold Redis is not a wrong Redis):
 *   seatlock:seat:{id}           remaining seats (the budget the script decrements)
 *   seatlock:seat:capacity:{id}  capacity, used to clamp compensation at the ceiling
 */
@Injectable()
export class SeatGateService implements OnModuleInit {
  private readonly logger = new Logger("SeatGate");
  private readonly failMode: "open" | "closed";
  /** Latched so an outage logs on transition, not once per claim. */
  private degraded = false;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @InjectModel(Section.name)
    private readonly sections: Model<SectionDocument>,
    config: ConfigService,
  ) {
    this.failMode = config.getOrThrow<"open" | "closed">("SEAT_FAIL_MODE");
  }

  onModuleInit(): void {
    // defineCommand goes through EVALSHA and re-sends the body on NOSCRIPT, so a Redis
    // restart (which flushes the script cache) heals itself without an app restart.
    this.redis.defineCommand("seatClaim", {
      numberOfKeys: 1,
      lua: LUA_CLAIM,
    });
    this.redis.defineCommand("seatReturn", {
      numberOfKeys: 2,
      lua: LUA_RETURN,
    });
    this.redis.defineCommand("seatClose", {
      numberOfKeys: 1,
      lua: LUA_CLOSE,
    });
  }

  get mode(): "open" | "closed" {
    return this.failMode;
  }

  /** Reserve one seat, or say no. Never throws for a Redis problem — that is the point. */
  async admit(sectionId: string): Promise<GateDecision> {
    if (this.redis.status !== "ready") {
      return this.degrade(`redis ${this.redis.status}`);
    }

    try {
      const first = await this.commands().seatClaim(this.key(sectionId));
      if (first === 1) return this.recovered({ result: "admitted" });
      if (first === 0) return this.recovered({ result: "rejected" });

      // -1: this section has no budget in Redis yet. Seed it from Mongo, then retry once.
      // Only the first claim after a Redis restart pays for this.
      await this.seed(sectionId);
      const second = await this.commands().seatClaim(this.key(sectionId));
      if (second === 1) return this.recovered({ result: "admitted" });
      if (second === 0) return this.recovered({ result: "rejected" });

      return this.degrade("budget not seeded");
    } catch (err) {
      // A missing section is a client error (404 from V1b would be), not a gate outage.
      if (err instanceof NotFoundException) throw err;
      return this.degrade(message(err));
    }
  }

  /**
   * Give the budget unit back when the claim did not consume a seat.
   *
   * Called on every V1b failure: V1b compensates Mongo in the same case, so this keeps
   * the two counters symmetric. Clamped at capacity so a doubled compensation cannot
   * make the gate over-admit.
   */
  async release(sectionId: string): Promise<void> {
    await this.compensate("seatReturn", sectionId, (c) =>
      c.seatReturn(this.key(sectionId), this.capacityKey(sectionId)),
    );
  }

  /**
   * The gate admitted, but Mongo says the section is full — so the budget was stale-high.
   * Collapse it to zero rather than leaving it to admit more work that cannot succeed.
   */
  async close(sectionId: string): Promise<void> {
    await this.compensate("seatClose", sectionId, (c) =>
      c.seatClose(this.key(sectionId)),
    );
  }

  /**
   * A failed compensation must never turn a 409 into a 500, so errors are logged and
   * swallowed; the reconciler rebuilds the counter from Mongo either way.
   */
  private async compensate(
    name: string,
    sectionId: string,
    run: (c: GateCommands) => Promise<number>,
  ): Promise<void> {
    if (this.redis.status !== "ready") return;
    try {
      const reply = await run(this.commands());
      // -1 means the key vanished under us (flush or eviction); nothing to repair.
      if (reply === -1) {
        this.logger.debug(`[${name}] no budget for ${sectionId}; skipped`);
      }
    } catch (err) {
      this.logger.warn(`[${name}] ${sectionId}: ${message(err)}`);
    }
  }

  /** Seed both keys from Mongo, tolerating a concurrent seeder. */
  private async seed(sectionId: string): Promise<void> {
    const section = await this.sections
      .findById(sectionId, { capacity: 1, seatsBooked: 1 })
      .lean();
    if (!section) throw new NotFoundException("section not found");

    const remaining = Math.max(0, section.capacity - section.seatsBooked);
    await this.redis
      .multi()
      .set(this.key(sectionId), remaining, "NX")
      .set(this.capacityKey(sectionId), section.capacity, "NX")
      .exec();

    this.logger.debug(
      `seeded ${sectionId}: ${remaining}/${section.capacity} remaining`,
    );
  }

  /** One log line per state change, not per claim — an outage must not become a load source. */
  private degrade(reason: string): GateDecision {
    if (!this.degraded) {
      this.degraded = true;
      const outcome =
        this.failMode === "open"
          ? "bypassing to V1b (claims continue; throughput = V1b)"
          : "shedding claims with 503 (registration is down)";
      this.logger.warn(`gate unavailable (${reason}) - ${outcome}`);
    }
    return this.failMode === "open"
      ? { result: "bypassed", reason }
      : { result: "unavailable", reason };
  }

  private recovered<T extends GateDecision>(decision: T): T {
    if (this.degraded) {
      this.degraded = false;
      this.logger.log("gate recovered - Redis is serving admissions again");
    }
    return decision;
  }

  private key(sectionId: string): string {
    return `${SEAT_KEY_PREFIX}${sectionId}`;
  }

  private capacityKey(sectionId: string): string {
    return `${SEAT_CAPACITY_KEY_PREFIX}${sectionId}`;
  }

  private commands(): GateCommands {
    return this.redis as unknown as GateCommands;
  }
}

interface GateCommands {
  seatClaim(budgetKey: string): Promise<number>;
  seatReturn(budgetKey: string, capacityKey: string): Promise<number>;
  seatClose(budgetKey: string): Promise<number>;
}

export const SEAT_KEY_PREFIX = "seatlock:seat:";
export const SEAT_CAPACITY_KEY_PREFIX = "seatlock:seat:capacity:";

/**
 * PLAN §5 verbatim, plus the -1 cold-key sentinel. The GET and the DECR are one script,
 * which is what makes this a counter and not a read-modify-write race.
 */
export const LUA_CLAIM = `
local v = redis.call('GET', KEYS[1])
if v == false then return -1 end
if tonumber(v) <= 0 then return 0 end
redis.call('DECR', KEYS[1])
return 1
`;

/** Compensation with a ceiling: the budget can never exceed capacity. */
export const LUA_RETURN = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
local remaining = tonumber(redis.call('GET', KEYS[1]))
local capacity = tonumber(redis.call('GET', KEYS[2]) or '-1')
if capacity >= 0 and remaining >= capacity then return remaining end
return redis.call('INCR', KEYS[1])
`;

/** Mongo said full: the budget was stale-high, so collapse it to the truth. */
export const LUA_CLOSE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
redis.call('SET', KEYS[1], 0)
return 0
`;

function message(err: unknown): string {
  const first = String((err as Error)?.message ?? err).split("\n")[0].trim();
  const code = (err as { code?: string })?.code;
  return code ? `${code}: ${first}` : first;
}
