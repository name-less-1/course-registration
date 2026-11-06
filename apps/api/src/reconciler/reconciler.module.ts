import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import {
  Registration,
  RegistrationSchema,
} from "../registrations/registration.schema";
import { Section, SectionSchema } from "../sections/section.schema";
import { MetricsModule } from "../infra/metrics.module";
import { ReconcilerController } from "./reconciler.controller";
import { ReconcilerService } from "./reconciler.service";

/**
 * The reconciler is a module of its own, not a provider inside `RegistrationModule`,
 * because it must be the only thing that writes `seatsBooked` from a count. Keeping the
 * two in separate modules makes that boundary visible in the file tree: the claim path
 * increments, the reconciler rebuilds, nothing else touches it.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Section.name, schema: SectionSchema },
      { name: Registration.name, schema: RegistrationSchema },
    ]),
    MetricsModule,
  ],
  controllers: [ReconcilerController],
  providers: [ReconcilerService],
  exports: [ReconcilerService],
})
export class ReconcilerModule {}
