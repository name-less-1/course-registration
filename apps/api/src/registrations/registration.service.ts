import {
  ConflictException,
  Injectable,
  NotFoundException,
  NotImplementedException,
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
import { MetricsService } from "../infra/metrics.module";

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
  ) {
    this.strategy = config.getOrThrow<SeatStrategy>("SEAT_STRATEGY");
  }

  async claim(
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
        default:
          throw new NotImplementedException(
            `strategy ${this.strategy} lands in week 3 (PLAN §10)`,
          );
      }
    } catch (err) {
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
            throw new ConflictException("section is full");
          }

          // Guard and increment in one write, so even a snapshot read cannot be stale.
          const bumped = await this.sections.updateOne(
            { _id: sectionOid, $expr: { $lt: ["$seatsBooked", "$capacity"] } },
            { $inc: { seatsBooked: 1 } },
            { session },
          );
          if (bumped.modifiedCount !== 1) {
            throw new ConflictException("section is full");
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
        ? new ConflictException("section is full")
        : new NotFoundException("section not found");
    }

    try {
      const registration = await this.registrations.create({
        studentId: new Types.ObjectId(studentId),
        sectionId: sectionOid,
        termId: bumped.termId,
        status: "active",
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });

      this.metrics.count("created");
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
      throw new ConflictException("section is full");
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
