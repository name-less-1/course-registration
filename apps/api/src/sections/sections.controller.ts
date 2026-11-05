import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { createSectionBodySchema } from "@seatlock/shared";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles, RolesGuard } from "../auth/roles.guard";
import { Section, SectionDocument } from "./section.schema";

@Controller("sections")
export class SectionsController {
  constructor(
    @InjectModel(Section.name)
    private readonly sections: Model<SectionDocument>,
  ) {}

  /** Catalogue with live availability. Public — the registration window is public data. */
  @Get()
  async list(@Query("termId") termId?: string, @Query("hot") hot?: string) {
    const filter: Record<string, unknown> = {};
    if (termId) filter.termId = new Types.ObjectId(termId);
    if (hot === "true") filter.hot = true;

    const rows = await this.sections
      .find(filter)
      .populate("courseId", "code title credits department")
      .lean();

    return rows.map((s) => ({
      id: s._id,
      course: s.courseId,
      termId: s.termId,
      instructor: s.instructor,
      schedule: s.schedule,
      capacity: s.capacity,
      seatsBooked: s.seatsBooked,
      available: Math.max(0, s.capacity - s.seatsBooked),
      hot: s.hot,
    }));
  }

  /** Something for the warm-up to target? Hot-section ids for the k6 skew. */
  @Get("hot")
  hotIds() {
    return this.sections.find({ hot: true }).distinct("_id");
  }

  @Get(":id")
  async one(@Param("id") id: string) {
    // 404, not 200-with-{error}: a client that has to inspect the body for a missing
    // resource will eventually forget to, and render a blank page as if it were fine.
    // A malformed id is the same answer as a missing one — there is no such section.
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException("section not found");
    const section = await this.sections
      .findById(id)
      .populate("courseId", "code title credits department")
      .lean();
    if (!section) throw new NotFoundException("section not found");
    return {
      id: section._id,
      course: section.courseId,
      termId: section.termId,
      instructor: section.instructor,
      schedule: section.schedule,
      capacity: section.capacity,
      seatsBooked: section.seatsBooked,
      available: Math.max(0, section.capacity - section.seatsBooked),
      hot: section.hot,
    };
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("registrar", "admin")
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const dto = createSectionBodySchema.parse(body);
    const section = await this.sections.create({
      courseId: new Types.ObjectId(dto.courseId),
      termId: new Types.ObjectId(dto.termId),
      instructor: dto.instructor,
      capacity: dto.capacity,
      schedule: dto.schedule ?? {},
      seatsBooked: 0,
    });
    return { id: section.id, capacity: section.capacity };
  }
}
