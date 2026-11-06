import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import {
  Registration,
  RegistrationSchema,
} from "./registration.schema";
import { Section, SectionSchema } from "../sections/section.schema";
import { RegistrationController } from "./registration.controller";
import { RegistrationService } from "./registration.service";
import { SeatGateService } from "./seat-gate.service";
import { MetricsModule } from "../infra/metrics.module";
import { ChaosService } from "../infra/chaos";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Registration.name, schema: RegistrationSchema },
      { name: Section.name, schema: SectionSchema },
    ]),
    MetricsModule,
  ],
  controllers: [RegistrationController],
  providers: [RegistrationService, SeatGateService, ChaosService],
})
export class RegistrationModule {}
