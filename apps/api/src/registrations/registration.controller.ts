import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  UseGuards,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { registerBodySchema } from "@seatlock/shared";
import { CurrentUser } from "../auth/current-user.decorator";
import { AuthedUser, JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles, RolesGuard } from "../auth/roles.guard";
import {
  Registration,
  RegistrationDocument,
} from "./registration.schema";
import { RegistrationService } from "./registration.service";

@Controller("registrations")
@UseGuards(JwtAuthGuard)
export class RegistrationController {
  constructor(
    private readonly registrationService: RegistrationService,
    @InjectModel(Registration.name)
    private readonly registrations: Model<RegistrationDocument>,
  ) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles("student")
  @HttpCode(201)
  async register(@CurrentUser() user: AuthedUser, @Body() body: unknown) {
    const dto = registerBodySchema.parse(body);
    return this.registrationService.claim(
      user.sub,
      dto.sectionId,
      dto.idempotencyKey,
    );
  }

  @Get("mine")
  mine(@CurrentUser() user: AuthedUser) {
    return this.registrations
      .find({ studentId: user.sub, status: "active" })
      .select("sectionId termId status createdAt")
      .lean();
  }
}
