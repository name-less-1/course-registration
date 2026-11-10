import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

/**
 * PLAN §8's chaos points, wired into the claim path.
 *
 * The point of a crash test is that the crash is *not* handled. A `throw` here would be
 * caught by the compensation path in `runV1b` / `runV2`, the seat would be given back,
 * and the leak the test is looking for would never exist. So this exits the process:
 * no `finally`, no session cleanup, no compensating decrement — the same thing a killed
 * container or an OOM kill does to a request in flight.
 *
 * Both points are off unless the environment says otherwise, and they are read through
 * the validated env schema so a typo (`FAIL_AFTER_GUARD=true`) is a startup error rather
 * than a silently disabled test.
 */
export type ChaosPoint = "after-redis-decr" | "after-guard" | "after-commit";

@Injectable()
export class ChaosService {
  private readonly logger = new Logger("Chaos");
  private readonly enabled: Record<ChaosPoint, boolean>;

  constructor(config: ConfigService) {
    this.enabled = {
      // V2: the gate has taken its unit and Mongo has not been touched. Repaired by
      // rebuilding the budget from `registrations`.
      "after-redis-decr": config.getOrThrow<boolean>("FAIL_AFTER_REDIS_DECR"),
      // V1b: the atomic guard has incremented `seatsBooked` and the row does not exist.
      // This is ADR-0002's accepted leak; only the reconciler can close it.
      "after-guard": config.getOrThrow<boolean>("FAIL_AFTER_GUARD"),
      // Chaos #2: the row exists and the response does not. This is not a leak — it is the
      // client's uncertainty. The test is that a retry with the same idempotency key finds
      // the row instead of booking a second seat.
      "after-commit": config.getOrThrow<boolean>("FAIL_AFTER_COMMIT"),
    };
  }

  /** Returns normally unless this point is armed, in which case it never returns. */
  maybeDie(point: ChaosPoint): void {
    if (!this.enabled[point]) return;
    this.logger.error(`chaos: killing the process at ${point} (PLAN §8)`);
    process.exit(137);
  }
}
