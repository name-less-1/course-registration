import {
  ConflictException,
  Injectable,
  NotFoundException,
  NotImplementedException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection, InjectModel } from "@nestjs/mongoose";
import { Connection, Model, Types } from "mongoose";
import { SeatStrategy } from "@seatlock/shared";
import {
  Registration,
  RegistrationDocument,
} from "./registration.schema";
import { Section, SectionDocument } from "../sections/section.schema";
import { SeatGateService } from "./seat-gate.service";
import { MetricsService } from "../infra/metrics.module";
import { ChaosService } from "../infra/chaos";
import { InFlightClaims } from "../infra/in-flight-claims";

/** The 409 message used by every version, so the V2 gate can tell "full" from "duplicate". */
const SECTION_FULL = "section is full";

export interface ClaimResult {
  registrationId: string;
  sectionId: string;
  status: string;
}


/**
 * The seat claim — the heart of the project (PLAN §5).
 * Exactly one strategy is live per deployment, selected by SEAT_STRATEGY so the same
 * k6 workload can be replayed against every version and compared.
 */
@Injectable()
export class RegistrationService {
  private readonly strategy: SeatStrategy;

  constructor(
    @InjectModel(Registration.name)
    private readonly registrations: Model<RegistrationDocument>,
    @InjectModel(Section.name)
    private readonly sections: Model<SectionDocument>,
    @InjectConnection() private readonly connection: Connection,
    config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly gate: SeatGateService,
    private readonly chaos: ChaosService,
    private readonly inFlight: InFlightClaims,
  ) {
    this.strategy = config.getOrThrow<SeatStrategy>("SEAT_STRATEGY");
  }

  /**
   * One claim, from the caller's point of view.
   *
   * The gauge brackets the whole decision - every strategy, and V2's gate call included -
   * because the reconciler's question is "has this section finished moving?", not "is
   * Mongo busy?". A claim that has taken a V2 budget unit and not yet inserted its row is
   * just as invisible to a count as one that has only run the V1b guard, so both are
   * recorded the same way, from before the first write to after the row is committed.
   */
  async claim(
    studentId: string,
    sectionId: string,
    idempotencyKey?: string,
  ): Promise<ClaimResult> {
    this.inFlight.enter(sectionId);
    try {
      return await this.dispatch(studentId, sectionId, idempotencyKey);
    } finally {
      // A gauge entry that outlives its claim would make the section unrepairable for the
      // rest of the process's life, so this is a `finally` and not a success path.
      this.inFlight.exit(sectionId);
    }
  }

  private async dispatch(
    studentId: string,
    sectionId: string,
    idempotencyKey?: string,
  ): Promise<ClaimResult> {
    try {
      switch (this.strategy) {
        case "v0":
          return await this.runV0(studentId, sectionId);
        case "v1":
          return await this.runV1(studentId, sectionId, idempotencyKey);
        case "v1b":
          return await this.runV1b(studentId, sectionId, idempotencyKey);
        case "v2":
          return await this.runV2(studentId, sectionId, idempotencyKey);
        default:
          throw new NotImplementedException(
            `strategy ${this.strategy} lands in week 3 (PLAN §10)`,
          );
      }
    } catch (err) {
      // A shed claim never reached a seat: it is not a conflict and not an error.
      if (err instanceof ServiceUnavailableException) {
        this.metrics.count("shed");
        throw err;
      }
      // The (studentId, sectionId) unique index is the last line of defence. Surface it
      // as 409, not 500 — a duplicate is a client-visible outcome, not a server fault.
      if ((err as { code?: number })?.code === 11000) {
        this.metrics.count("conflict");
        throw new ConflictException("already registered for this section");
      }
      this.metrics.count(err instanceof ConflictException ? "conflict" : "error");
      throw err;
    }
  }

  /**
   * V2 — Redis admission gate in front of V1b (PLAN §5).
   *
   * The gate answers "is there a seat left" from a Lua-maintained counter, so a full
   * section is refused without a Mongo round trip. V1b still decides who wins; the gate
   * only decides who gets to try. That is deliberate: it means neither a stale counter
   * nor a missing Redis can produce a wrong registration.
   */
  private async runV2(
    studentId: string,
    sectionId: string,
    idempotencyKey?: string,
  ): Promise<ClaimResult> {
    // A replay must not consume a second budget unit. Same fast path as V1/V1b.
    if (idempotencyKey) {
      const existing = await this.registrations
        .findOne({ idempotencyKey })
        .lean();
      if (existing) return this.replay(existing, sectionId);
    }

    const decision = await this.gate.admit(sectionId);
    this.metrics.redisClaim(decision.result);

    if (decision.result === "rejected") {
      // No Mongo call at all: this is the whole point of the gate.
      throw new ConflictException(SECTION_FULL);
    }
    if (decision.result === "unavailable") {
      // V2b: refusing to guess. Loud by design, and counted as shed, not conflict.
      throw new ServiceUnavailableException(
        "seat gate unavailable; registration is paused",
      );
    }

    const admitted = decision.result === "admitted";
    // PLAN §8: the gate's unit is spent and Mongo has not been touched. Nothing below
    // compensates when the process dies here - that is the point of the test.
    if (admitted) this.chaos.maybeDie("after-redis-decr");
    try {
      return await this.runV1b(studentId, sectionId, idempotencyKey);
    } catch (err) {
      if (admitted) {
        // V1b compensates Mongo on every failure, so the gate must give its unit back for
        // the same reason. "Full" is the exception: the budget was stale-high, so the
        // truthful repair is to collapse it, not to inflate it by one.
        if (isSectionFull(err)) await this.gate.close(sectionId);
        else await this.gate.release(sectionId);
      }
      throw err;
    }
  }

  private async runV0(
    studentId: string,
    sectionId: string,
  ): Promise<ClaimResult> {
    const result = await this.v0(studentId, sectionId);
    this.metrics.count("created");
    return result;
  }

  private async runV1(
    studentId: string,
    sectionId: string,
    idempotencyKey?: string,
  ): Promise<ClaimResult> {
    // Fast path for a replay: the key already produced a registration, return it.
    if (idempotencyKey) {
      const existing = await this.registrations
        .findOne({ idempotencyKey })
        .lean();
      if (existing) return this.replay(existing, sectionId);
    }

    const sectionOid = new Types.ObjectId(sectionId);
    const studentOid = new Types.ObjectId(studentId);
    const session = await this.connection.startSession();

    try {
      let result: ClaimResult | undefined;

      await session.withTransaction(
        async () => {
          const section = await this.sections
            .findOne(
              { _id: sectionOid },
              { seatsBooked: 1, capacity: 1, termId: 1 },
              { session },
            )
            .lean();
          if (!section) throw new NotFoundException("section not found");
          if (section.seatsBooked >= section.capacity) {
            throw new ConflictException(SECTION_FULL);
          }

          // Guard and increment in one write, so even a snapshot read cannot be stale.
          const bumped = await this.sections.updateOne(
            { _id: sectionOid, $expr: { $lt: ["$seatsBooked", "$capacity"] } },
            { $inc: { seatsBooked: 1 } },
            { session },
          );
          if (bumped.modifiedCount !== 1) {
            throw new ConflictException(SECTION_FULL);
          }

          const [registration] = await this.registrations.create(
            [
              {
                studentId: studentOid,
                sectionId: sectionOid,
                termId: section.termId,
                status: "active",
                ...(idempotencyKey ? { idempotencyKey } : {}),
              },
            ],
            { session },
          );

          result = {
            registrationId: registration.id,
            sectionId,
            status: registration.status,
          };
        },
        {
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
        },
      );

      this.metrics.count("created");
      return result;
    } catch (err) {
      // A duplicate key inside the transaction aborted it, so the $inc was rolled back.
      // With a key, that means someone else won the same claim: answer with their row.
      if (idempotencyKey && (err as { code?: number })?.code === 11000) {
        const existing = await this.registrations
          .findOne({ idempotencyKey })
          .lean();
        if (existing) {
          this.metrics.count("created");
          return this.replay(existing, sectionId);
        }
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }

  /**
   * V1b — single-document atomic guard + compensation (ADR-0002).
   *
   * The capacity decision lives in one document, so it does not need a transaction. The
   * guard goes into the update predicate: if the increment applies, a seat was free at
   * the moment of the write. There is no snapshot to go stale and no transaction body
   * for the driver to replay, which is what V1's retry storm consisted of.
   *
   * What that buys is throughput. What it gives up is crash-atomicity: if the process
   * dies between the increment and the insert, the seat stays counted but no row exists.
   * That leak is in the safe direction (we under-admit, never oversell) and the
   * reconciler closes it. Every non-crash failure is compensated inline.
   */
  private async runV1b(
    studentId: string,
    sectionId: string,
    idempotencyKey?: string,
  ): Promise<ClaimResult> {
    if (idempotencyKey) {
      const existing = await this.registrations
        .findOne({ idempotencyKey })
        .lean();
      if (existing) return this.replay(existing, sectionId);
    }

    const sectionOid = new Types.ObjectId(sectionId);

    const bumped = await this.sections
      .findOneAndUpdate(
        { _id: sectionOid, $expr: { $lt: ["$seatsBooked", "$capacity"] } },
        { $inc: { seatsBooked: 1 } },
        { returnDocument: "after", projection: { termId: 1 } },
      )
      .lean();

    if (!bumped) {
      // A full section and a missing one are different answers for the client, so the
      // rejection path pays one extra index lookup to tell them apart.
      const exists = await this.sections.exists({ _id: sectionOid });
      throw exists
        ? new ConflictException(SECTION_FULL)
        : new NotFoundException("section not found");
    }

    // PLAN §8 / ADR-0002: the guard has counted a seat that has no row yet. A process
    // that dies here leaks exactly one seat, which is the leak the reconciler exists to
    // close and the reason this flag must be a crash rather than a throw.
    this.chaos.maybeDie("after-guard");

    try {
      const registration = await this.registrations.create({
        studentId: new Types.ObjectId(studentId),
        sectionId: sectionOid,
        termId: bumped.termId,
        status: "active",
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });

      this.metrics.count("created");
      // PLAN §8, chaos #2: the row is committed and the client will never hear about it.
      // Nothing is lost and nothing leaks - the test is that a retry carrying the same
      // idempotency key answers with this row instead of booking a second seat.
      this.chaos.maybeDie("after-commit");
      return {
        registrationId: registration.id,
        sectionId,
        status: registration.status,
      };
    } catch (err) {
      // The guard succeeded, so this seat is held. Give it back before rethrowing —
      // the unique (studentId, sectionId) index guarantees a failed insert created no
      // row, so this decrement cannot hand a seat to someone twice.
      const duplicate = (err as { code?: number })?.code === 11000;
      await this.sections.updateOne(
        { _id: sectionOid },
        { $inc: { seatsBooked: -1 } },
      );
      this.metrics.compensate(duplicate ? "duplicate" : "error");

      // A duplicate key with a key attached means someone else won the same claim:
      // answer with their row, the same as V1 does after its transaction aborts.
      if (duplicate && idempotencyKey) {
        const existing = await this.registrations
          .findOne({ idempotencyKey })
          .lean();
        if (existing) {
          this.metrics.count("created");
          return this.replay(existing, sectionId);
        }
      }
      throw err;
    }
  }

  private replay(
    registration: { _id: unknown; status: string },
    sectionId: string,
  ): ClaimResult {
    return {
      registrationId: String(registration._id),
      sectionId,
      status: registration.status,
    };
  }

  /**
   * V0 — naive read → check → write (PLAN §5). Deliberately non-atomic.
   * Purpose: prove the oversell bug exists and record the latency floor.
   * Do not "fix" this: it is the control in the experiment.
   */
  private async v0(
    studentId: string,
    sectionId: string,
  ): Promise<ClaimResult> {
    const section = await this.sections.findById(sectionId).lean();
    if (!section) throw new NotFoundException("section not found");
    if (section.seatsBooked >= section.capacity) {
      throw new ConflictException(SECTION_FULL);
    }

    await this.sections.updateOne(
      { _id: section._id },
      { $inc: { seatsBooked: 1 } },
    );
    const registration = await this.registrations.create({
      studentId: new Types.ObjectId(studentId),
      sectionId: section._id,
      termId: section.termId,
      status: "active",
    });

    return {
      registrationId: registration.id,
      sectionId,
      status: registration.status,
    };
  }
}

/**
 * Distinguish "the section is full" from "already registered" on a V1b failure: the V2
 * gate repairs the first (its budget was stale) and compensates the second (symmetric
 * with V1b's own Mongo compensation). Both are ConflictExceptions, hence the message.
 */
function isSectionFull(err: unknown): boolean {
  if (!(err instanceof ConflictException)) return false;
  const response = err.getResponse();
  const text =
    typeof response === "string"
      ? response
      : String((response as { message?: unknown }).message ?? "");
  return text === SECTION_FULL;
}

