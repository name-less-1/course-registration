import {
  ConflictException,
  Injectable,
  NotFoundException,
  NotImplementedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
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
 * The seat claim — the heart of the project (README §5).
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
    config: ConfigService,
    private readonly metrics: MetricsService,
  ) {
    this.strategy = config.getOrThrow<SeatStrategy>("SEAT_STRATEGY");
  }

  async claim(
    studentId: string,
    sectionId: string,
  ): Promise<ClaimResult> {
    try {
      switch (this.strategy) {
        case "v0":
          return await this.runV0(studentId, sectionId);
        default:
          throw new NotImplementedException(
            `strategy ${this.strategy} lands in week 2/3 (README §10)`,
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

  /**
   * V0 — naive read → check → write (README §5). Deliberately non-atomic.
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
